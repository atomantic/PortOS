import { useRef, useMemo, useEffect, useState, useCallback, Suspense } from 'react';
import * as THREE from 'three';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { Sparkles } from '../../lib/three/effects.jsx';
import { GltfPrimitive, useClonedGltf, useGLTF } from '../../lib/three/gltf.js';
import { SceneParent, useFrame } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import {
  AGENT_STATES,
  resolveMuseMotion,
  MUSE_IN_PLACE_SUFFIX,
  MUSE_SPEAKING_GESTURE,
  MUSE_ROOT_MOTION_CLIPS,
} from './constants';
import CoSAvatarOrbitControls from './CoSAvatarOrbitControls';
import CoSBackgroundCamera from './CoSBackgroundCamera';
import CoSCanvasGuard from './CoSCanvasGuard';
import CoSInvalidateOnStateChange from './CoSInvalidateOnStateChange';
import { withInPlaceClips } from '../../utils/animationClips';
import { fitModelToHeight } from '../../utils/modelFit';
import { graphMotionSettings } from '../graph3d/GraphScene';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

const MODEL_URL = '/api/avatar/model.glb';
const TARGET_HEIGHT = 1.9; // world units — fills the fixed portrait frame
const VERTICAL_LIFT = 0.05; // small upward nudge off the exact frame center
const FADE = 0.35; // crossfade seconds between state loops
const buildMuseAnimations = (animations) => (
  withInPlaceClips(animations, MUSE_ROOT_MOTION_CLIPS, MUSE_IN_PLACE_SUFFIX)
);

// Loaded avatar rendered with its own textures/materials. When the GLB ships
// animation clips (the bundled RobotExpressive default does), an AnimationMixer
// drives the skeleton per CoS state and `speaking`; otherwise it falls back to
// the gentle procedural float so static GLBs still render. The per-state color
// lives entirely in the surrounding lights/halo/glow/sparkles (see Scene) — the
// model itself keeps its real colors rather than being tinted.
function GLBAvatar({ state, speaking }) {
  const group = useSceneObject(() => new THREE.Group(), []);
  // Append the treadmill (in-place) variants of the root-motion clips so the
  // coding montage can run/walk without drifting.
  const { scene, actions, names, mixer } = useClonedGltf(
    MODEL_URL,
    buildMuseAnimations,
  );
  const hasClips = names.length > 0;

  // Fit the model to the viewport ONCE per scene (absolute `setScalar`, so it
  // must not re-run on state changes or the avatar would pop between sizes).
  // Keep the GLB's original materials so the model renders in full texture and
  // color — we only flip a couple of per-mesh flags. Frustum culling is
  // disabled because animated poses (arms out, jump, running) can exceed the
  // bind-pose bounding box and would otherwise blink the avatar out mid-clip.
  useEffect(() => {
    scene.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.castShadow = false;
      obj.receiveShadow = false;
      obj.frustumCulled = false;
    });

    // Fit into a fixed height so different models render consistently. Centered
    // vertically rather than resting its feet on the ground glow (the way the
    // mini-character and OpenWorld player do): this is a fixed portrait frame,
    // so the body reads best balanced on the camera's look-at point.
    fitModelToHeight(scene, { targetHeight: TARGET_HEIGHT, yOffset: VERTICAL_LIFT });
  }, [scene]);

  // --- Animation driving -------------------------------------------------
  // Every state resolves to ONE ordered step list (see `resolveMuseMotion`): a
  // length-1 list is a plain base loop, a longer one is a montage this
  // component's `finished` listener advances through. `gestureActiveRef` defers
  // and restores around the one-shot speaking gesture so a state change
  // mid-gesture still lands on the latest state.
  const activeRef = useRef(null);                       // currently-playing action
  const motionRef = useRef({ steps: [], index: 0 });    // live step list + position
  const gestureActiveRef = useRef(false);
  const speakingRef = useRef(false);

  // Crossfade the currently-active action to `clipName`. `loop`: 'once' → a
  // single LoopOnce; `{ reps: N }` → a finite LoopRepeat that fires `finished`
  // after N cycles (used to advance a montage); 'infinite' → an endless loop.
  const fadeTo = useCallback((clipName, { timeScale = 1, loop = 'infinite', duration = FADE } = {}) => {
    const next = actions[clipName];
    if (!next) return;
    next.reset();
    next.enabled = true;
    next.setEffectiveTimeScale(timeScale);
    next.setEffectiveWeight(1);
    const reps = loop === 'once' ? 1 : (loop?.reps ?? 0);
    if (reps > 0) {
      // Finite: one shot (`once`) or N reps of a montage step. Clamp on the last
      // frame so it holds its (near-neutral) end pose through the crossfade to
      // the next action instead of snapping toward the bind pose.
      next.setLoop(loop === 'once' ? THREE.LoopOnce : THREE.LoopRepeat, reps);
      next.clampWhenFinished = true;
    } else {
      next.setLoop(THREE.LoopRepeat, Infinity);
      next.clampWhenFinished = false;
    }
    next.fadeIn(duration).play();
    const prev = activeRef.current;
    if (prev && prev !== next) prev.fadeOut(duration);
    activeRef.current = next;
  }, [actions]);

  // Play step `index` of the current motion (wraps). `index` is always ≥ 0 at
  // every call site (0, the current index, or current + 1), so a plain modulo is
  // enough. Steps were pre-filtered to clips the loaded GLB actually has.
  const playStep = useCallback((index, duration) => {
    const motion = motionRef.current;
    if (!motion.steps.length) return;
    const i = index % motion.steps.length;
    motion.index = i;
    const step = motion.steps[i];
    fadeTo(step.clip, { timeScale: step.timeScale, loop: step.loop, duration });
  }, [fadeTo]);

  // The current state's playable steps, resolved against the loaded clips (which
  // include the synthesized in-place variants, so a montage can name `Running`
  // without drifting the fixed frame). Memoized so the state effect below has a
  // stable dependency.
  const steps = useMemo(() => resolveMuseMotion(state, names), [state, names]);

  // Start / crossfade to the current state's motion.
  useEffect(() => {
    if (!steps.length) return;
    motionRef.current = { steps, index: 0 };
    // Mid-gesture: don't crossfade now — the gesture's finish handler restores
    // from the ref, so the latest state still wins.
    if (gestureActiveRef.current) return;
    playStep(0);
  }, [playStep, steps]);

  // Persistent `finished` listener with two jobs: (1) when the one-shot speaking
  // gesture finishes, hand control back to the live motion (read from the ref so
  // a state change mid-gesture still lands correctly); (2) when a finite montage
  // step finishes, advance to the next step. A single-step motion is either an
  // infinite loop (never fires) or a clamped pose that must hold (`sleeping`),
  // so only a multi-step motion advances.
  useEffect(() => {
    if (!hasClips) return;
    const gesture = actions[MUSE_SPEAKING_GESTURE];
    const onFinished = (e) => {
      if (gestureActiveRef.current) {
        if (gesture && e.action !== gesture) return; // ignore body clips finishing
        gestureActiveRef.current = false;
        playStep(motionRef.current.index, 0.25); // back to the step we were on
        return;
      }
      // Advance the montage when the active step completes its reps.
      if (motionRef.current.steps.length > 1 && e.action === activeRef.current) {
        playStep(motionRef.current.index + 1);
      }
    };
    mixer.addEventListener('finished', onFinished);
    return () => mixer.removeEventListener('finished', onFinished);
  }, [playStep, hasClips, actions, mixer]);

  // Speaking overlay: on the false→true edge, crossfade to the gesture once.
  // The persistent listener above returns to the current motion step when it
  // finishes.
  useEffect(() => {
    if (!hasClips) return;
    const was = speakingRef.current;
    speakingRef.current = speaking;
    if (!speaking || was) return; // only fire on the rising edge

    const gesture = actions[MUSE_SPEAKING_GESTURE];
    if (!gesture) return;
    // Skip if a single-step state is already resting on the gesture clip.
    const current = motionRef.current.steps;
    if (current.length === 1 && gesture === actions[current[0].clip]) return;

    gestureActiveRef.current = true;
    fadeTo(MUSE_SPEAKING_GESTURE, { loop: 'once', duration: 0.2 });
  }, [fadeTo, speaking, hasClips, actions]);

  // Subtle container float. The clip drives the body; this only adds the gentle
  // sway/head-bob so the avatar never feels frozen between clip transitions.
  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const rotSpeed =
      state === 'sleeping' ? 0.15 :
      state === 'coding' ? 0.55 :
      state === 'investigating' ? 0.4 :
      state === 'thinking' ? 0.25 : 0.3;
    group.rotation.y = Math.sin(t * rotSpeed) * 0.2;
    group.rotation.x = speaking
      ? Math.sin(t * 10) * 0.03
      : Math.sin(t * 0.3) * 0.02;
  });

  return (
    <SceneParent object={group}>
      <GltfPrimitive object={scene} />
    </SceneParent>
  );
}

function Halo({ color, state }) {
  const halo = useSceneObject(() => createMesh(
    new THREE.RingGeometry(0.85, 1.05, 64),
    new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.28, side: THREE.DoubleSide }),
    { position: [0, 0.15, -0.55] },
  ), []);
  useObjectProps(halo.material, { color });
  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    const speed = state === 'sleeping' ? 0.1 : 0.3;
    halo.rotation.z = t * speed;
    halo.material.opacity = state === 'sleeping' ? 0.12 : 0.28 + Math.sin(t * 2) * 0.08;
  });
  return null;
}

function GroundGlow({ color }) {
  const glow = useSceneObject(() => createMesh(
    new THREE.CircleGeometry(1.2, 32),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 0.3, transparent: true, opacity: 0.12 }),
    { rotation: [-Math.PI / 2, 0, 0], position: [0, -1.25, 0] },
  ), []);
  useObjectProps(glow.material, { color, emissive: color });
  return null;
}

const STATE_SPARKLES = {
  ideating: { count: 40, scale: 2.5, size: 4, speed: 1 },
  thinking: { count: 30, scale: 2.5, size: 3, speed: 0.6 },
  coding: { count: 55, scale: 3, size: 2, speed: 2 },
  investigating: { count: 40, scale: 3, size: 3.5, speed: 1.4 },
};
const AMBIENT_SPARKLES = { count: 15, scale: 3, size: 1.5, speed: 0.3 };

function StateEffects({ color, state }) {
  return <Sparkles {...(STATE_SPARKLES[state] || AMBIENT_SPARKLES)} color={color} />;
}

// Neutral, even lighting so the model renders in its own full texture and
// color. The per-state hue lives in the accent point light + halo / ground
// glow / sparkles rather than being painted onto the model.
function SceneLights({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.7 }), []);
  useSceneObject(() => withProps(new THREE.HemisphereLight(), { intensity: 0.55, color: '#ffffff', groundColor: '#3a3a52' }), []);
  useSceneObject(() => withProps(new THREE.DirectionalLight(), { position: [3, 5, 4], intensity: 1.1 }), []);
  const accent = useSceneObject(() => withProps(new THREE.PointLight(), { position: [2, 3, 4], intensity: 0.45 }), []);
  useSceneObject(() => withProps(new THREE.PointLight(), { position: [-2, 1, 3], intensity: 0.25, color: '#f472b6' }), []);
  useObjectProps(accent, { color });
  return null;
}

function Scene({ state, speaking, background }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;

  return (
    <>
      <CoSBackgroundCamera enabled={background} z={3.3} />

      <CoSInvalidateOnStateChange state={state} speaking={speaking} />

      <SceneLights color={color} />
      <Halo color={color} state={state} />
      <GLBAvatar state={state} speaking={speaking} />
      <StateEffects color={color} state={state} />
      <GroundGlow color={color} />

      <CoSAvatarOrbitControls />
    </>
  );
}

function MissingModelHint({ background = false }) {
  return (
    <div className={`${background ? 'relative w-full h-full min-h-full' : 'relative w-full aspect-[5/6]'} flex flex-col items-center justify-center rounded-lg border border-port-border bg-port-card/60 text-center p-3`}>
      <div className="text-3xl mb-2">🎭</div>
      <div className="text-xs font-semibold text-gray-200 mb-1">No avatar model</div>
      <div className="text-[10px] text-gray-400 mb-1.5">Run <code className="text-port-accent">npm run setup:data</code> or drop a GLB at</div>
      <code className="text-[9px] text-port-accent break-all leading-tight">
        data/avatar/model.glb
      </code>
    </div>
  );
}

function LoadingPlaceholder({ background = false }) {
  return (
    <div className={`${background ? 'relative w-full h-full min-h-full' : 'relative w-full aspect-[5/6]'} flex items-center justify-center`}>
      <div className="text-xs text-gray-500 animate-pulse">loading…</div>
    </div>
  );
}

export default function MuseCoSAvatar({ state, speaking, background = false }) {
  // null = checking, true = GLB present, false = missing
  const [modelPresent, setModelPresent] = useState(null);
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    let cancelled = false;
    fetch(MODEL_URL, { method: 'HEAD' })
      .then((r) => {
        if (!cancelled) setModelPresent(r.ok);
      })
      .catch(() => {
        if (!cancelled) setModelPresent(false);
      });
    return () => { cancelled = true; };
  }, []);

  if (modelPresent === null) return <LoadingPlaceholder background={background} />;
  if (!modelPresent) return <MissingModelHint background={background} />;

  return (
    <CoSCanvasGuard
      label="Muse 3D avatar. Drag to rotate."
      background={background}
    >
      <ThreeCanvas
        camera={{ position: [0, 0, 3.3], fov: 45 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Suspense fallback={null}>
          <Scene state={state} speaking={speaking} background={background} />
        </Suspense>
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}

// Preload cache once URL is known to exist.
useGLTF.preload(MODEL_URL);

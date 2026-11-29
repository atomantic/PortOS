import { useRef, useMemo, useEffect, useState, Suspense } from 'react';
import * as THREE from 'three';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { createMesh, withProps } from '../../lib/three/assignProps.js';
import { GltfPrimitive, useClonedGltf } from '../../lib/three/gltf.js';
import { SceneParent, useFrame } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import { AGENT_STATES } from './constants';
import CoSAvatarOrbitControls from './CoSAvatarOrbitControls';
import CoSBackgroundCamera from './CoSBackgroundCamera';
import CoSCanvasGuard from './CoSCanvasGuard';
import CoSInvalidateOnStateChange from './CoSInvalidateOnStateChange';
import { resolvePlaybackClip } from '../../hooks/useAvatarCapabilities';
import { fitModelToHeight } from '../../utils/modelFit';
import { graphMotionSettings } from '../graph3d/GraphScene';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

// Kenney Mini Characters (CC0) ship 32 named clips. We map the CoS agent
// states onto the most evocative ones. Each entry has a clip name plus a
// per-state turntable rotation speed so the body language reads at a glance.
const STATE_CLIP_MAP = {
  sleeping:      { clip: 'sit',       rot: 0.05, timeScale: 0.6 },
  thinking:      { clip: 'idle',      rot: 0.15, timeScale: 0.8 },
  coding:        { clip: 'walk',      rot: 0.0,  timeScale: 1.4 },
  investigating: { clip: 'interact-right', rot: 0.0, timeScale: 1.0 },
  reviewing:     { clip: 'emote-yes', rot: 0.0,  timeScale: 0.9 },
  planning:      { clip: 'idle',      rot: 0.4,  timeScale: 1.0 },
  ideating:      { clip: 'sprint',    rot: 0.0,  timeScale: 1.2 },
};
const FALLBACK = { clip: 'idle', rot: 0.2, timeScale: 1.0 };

// Shared ground-plane Y. The character's feet rest here AND the shadow/glow
// disc sits here, so they can never drift apart. Lowering this value pushes
// the whole avatar down in frame (~210px per world unit at this camera).
const GROUND_Y = -1.4;

// Kenney mini-characters are authored ~1.7 units tall already, but we normalize
// so any dropped-in model fills the frame the same way.
const TARGET_HEIGHT = 2.6;

// Variants shipped in data.reference/avatar/ and seeded into data/avatar/ by
// `npm run setup:data`. For these the "missing model" case means the seed
// hasn't run yet — not that the user must supply their own GLB.
const BUNDLED_VARIANTS = new Set(['mini-male-c', 'mini-female-d']);

function buildModelUrl(variant) {
  return variant ? `/api/avatar/model.glb?variant=${encodeURIComponent(variant)}` : '/api/avatar/model.glb';
}

function MiniCharacter({ state, speaking, variant, coverage = null }) {
  const url = useMemo(() => buildModelUrl(variant), [variant]);
  const group = useSceneObject(() => new THREE.Group(), []);
  const { scene, actions, names } = useClonedGltf(url);

  // Fit the character into a consistent height regardless of source scale.
  // Recenter horizontally; rest the feet on the shared ground plane (GROUND_Y)
  // rather than centering vertically so the character stands in frame with its
  // feet on the shadow disc.
  useEffect(() => {
    fitModelToHeight(scene, { targetHeight: TARGET_HEIGHT, feetOnGround: true, yOffset: GROUND_Y });
  }, [scene]);

  // Resolve the active clip for this state, falling back gracefully. With a
  // coverage report (a rigged record, #5894) the covered clip wins when the
  // GLB carries it, else playback degrades to a clip the character actually
  // has — an uncovered state never freezes the frame or pretends coverage.
  const cfg = STATE_CLIP_MAP[state] || FALLBACK;
  const clipName = useMemo(() => (
    resolvePlaybackClip(names, { state, coverage, fallbacks: [cfg.clip, 'idle'] })
  ), [names, state, coverage, cfg.clip]);

  // Crossfade between clips on state change.
  const prevClip = useRef(null);
  useEffect(() => {
    const next = actions[clipName];
    if (!next) return;
    next.reset().setEffectiveTimeScale(cfg.timeScale || 1).fadeIn(0.3).play();
    if (prevClip.current && prevClip.current !== next) {
      prevClip.current.fadeOut(0.3);
    }
    prevClip.current = next;
    return () => {
      next.fadeOut(0.3);
    };
  }, [actions, clipName, cfg.timeScale]);

  // Turntable rotation + speaking head-bob.
  useFrame((_, delta) => {
    group.rotation.y += (cfg.rot || 0) * delta;
    const bob = speaking ? Math.sin(performance.now() * 0.012) * 0.03 : 0;
    group.position.y = bob;
  });

  return (
    <SceneParent object={group}>
      <GltfPrimitive object={scene} />
    </SceneParent>
  );
}

function StageLighting({ color }) {
  useSceneObject(() => withProps(new THREE.AmbientLight(), { intensity: 0.6 }), []);
  useSceneObject(() => withProps(new THREE.DirectionalLight(), { position: [3, 5, 4], intensity: 1.2 }), []);
  const accent = useSceneObject(() => withProps(new THREE.PointLight(), { position: [-3, 2, 3], intensity: 0.5 }), []);
  // Soft ground glow tinted by state — sits on the shared ground plane so it
  // stays under the character's feet (slight +0.01 lift avoids z-fighting with
  // the lowest foot geometry).
  const glow = useSceneObject(() => createMesh(
    new THREE.CircleGeometry(1.1, 48),
    new THREE.MeshStandardMaterial({ emissiveIntensity: 0.25, transparent: true, opacity: 0.15 }),
    { rotation: [-Math.PI / 2, 0, 0], position: [0, GROUND_Y + 0.01, 0] },
  ), []);
  useObjectProps(accent, { color });
  useObjectProps(glow.material, { color, emissive: color });
  return null;
}

function Scene({ state, speaking, background, variant, coverage = null }) {
  const stateConfig = AGENT_STATES[state] || AGENT_STATES.sleeping;
  const color = stateConfig.color;
  return (
    <>
      <CoSBackgroundCamera enabled={background} z={3.6} />
      <CoSInvalidateOnStateChange state={state} speaking={speaking} />
      <StageLighting color={color} />
      <MiniCharacter state={state} speaking={speaking} variant={variant} coverage={coverage} />
      <CoSAvatarOrbitControls />
    </>
  );
}

function MissingModelHint({ background = false, bundled = false }) {
  return (
    <div className={`${background ? 'relative w-full h-full min-h-full' : 'relative w-full aspect-[5/6]'} flex flex-col items-center justify-center rounded-lg border border-port-border bg-port-card/60 text-center p-3`}>
      <div className="text-3xl mb-2">🧍</div>
      {bundled ? (
        <>
          <div className="text-xs font-semibold text-gray-200 mb-1">Model not yet seeded</div>
          <div className="text-[10px] text-gray-400 mb-1.5">Run</div>
          <code className="text-[9px] text-port-accent break-all leading-tight">npm run setup:data</code>
        </>
      ) : (
        <>
          <div className="text-xs font-semibold text-gray-200 mb-1">No mini-character model</div>
          <code className="text-[9px] text-port-accent break-all leading-tight">data/avatar/&lt;variant&gt;.glb</code>
        </>
      )}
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

// `variant` is wired by the per-character style wrappers (MiniCharMaleC, etc.)
// or a `rigged-<modelId>` spelling for an animated record (ChiefOfStaff passes
// that record's coverage so playback falls back to a present clip).
export default function MiniCharacterCoSAvatar({ state, speaking, background = false, variant = 'mini-male-c', coverage = null }) {
  const [modelPresent, setModelPresent] = useState(null);
  const url = useMemo(() => buildModelUrl(variant), [variant]);
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    let cancelled = false;
    fetch(url, { method: 'HEAD' })
      .then((r) => { if (!cancelled) setModelPresent(r.ok); })
      .catch(() => { if (!cancelled) setModelPresent(false); });
    return () => { cancelled = true; };
  }, [url]);

  const bundled = BUNDLED_VARIANTS.has(variant);
  if (modelPresent === null) return <LoadingPlaceholder background={background} />;
  if (!modelPresent) return <MissingModelHint background={background} bundled={bundled} />;

  return (
    <CoSCanvasGuard
      label="Mini-character avatar. Drag to rotate."
      background={background}
      resetKey={url}
    >
      <ThreeCanvas
        camera={{ position: [0, 0.2, 3.0], fov: 40 }}
        style={{ width: '100%', height: '100%', background: 'transparent' }}
        gl={{ alpha: true, antialias: true }}
        {...graphMotionSettings(reduceMotion)}
      >
        <Suspense fallback={null}>
          <Scene state={state} speaking={speaking} background={background} variant={variant} coverage={coverage} />
        </Suspense>
      </ThreeCanvas>
    </CoSCanvasGuard>
  );
}

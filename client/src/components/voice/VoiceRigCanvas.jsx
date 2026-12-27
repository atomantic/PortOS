/** Shared call and rehearsal renderer. Only the handset listens to assistant audio. */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { DirectionalLight, HemisphereLight, NoToneMapping, OrthographicCamera } from 'three';
import { normalizePortraitLook } from '../../../../server/lib/humanoidAvatars/portraitLook.js';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { useFrame, useThree } from '../../lib/three/sceneContext.jsx';
import { useSceneAttachment, useSceneObject } from '../../lib/three/sceneObject.js';
import { interpolateVoiceRigPose, NEUTRAL_RIG_POSE, resetVoiceRigPose, weightsForViseme } from '../../lib/voiceRigMotion.js';
import { blendCallableMouthPose } from '../../lib/voiceRigCallablePose.js';
import { sampleVoiceRigCallableSpeech, sampleVoiceRigSpeech, subscribeVoiceRigSpeech } from '../../services/voiceRigAudio.js';
import { frameVoiceRig } from './voiceRigModel.js';
import { mountPortraitFit } from './portraitFit.js';
import { createPortraitMaterials } from './metaHumanPortrait.js';

const PHRASE = [5, 0, 3, 4, 14, 2, 7, 1, 5, 14, 14];
function rehearsalPose(expression, time) {
  switch (expression) {
    case 'speech': return weightsForViseme(PHRASE[Math.floor(time * 6) % PHRASE.length]);
    case 'open': return weightsForViseme(0);
    case 'round': return weightsForViseme(3);
    case 'smile': return { lip_corner_puller_l: .75, lip_corner_puller_r: .75 };
    case 'blink': return { eyes_closed_l: 1, eyes_closed_r: 1 };
    default: return NEUTRAL_RIG_POSE;
  }
}

function StudioLights({ portrait, look }) {
  const materials = useRef(null);
  useLayoutEffect(() => {
    const copies = createPortraitMaterials(portrait);
    materials.current = copies;
    return () => { copies.dispose(); materials.current = null; };
  }, [portrait]);
  const sky = useSceneObject(() => new HemisphereLight(0xfffaff, 0xc6adab), []);
  const key = useSceneObject(() => {
    const light = new DirectionalLight(0xffeee0);
    light.position.set(-.57, .72, 1);
    return light;
  }, []);
  const fill = useSceneObject(() => {
    const light = new DirectionalLight(0xe5efff);
    light.position.set(.66, .15, 1);
    return light;
  }, []);
  const rim = useSceneObject(() => {
    const light = new DirectionalLight(0xcde1ff);
    light.position.set(.85, .65, -1.2);
    return light;
  }, []);
  const edge = useSceneObject(() => {
    const light = new DirectionalLight(0xffebce);
    light.position.set(-.8, 1, -1.5);
    return light;
  }, []);
  useLayoutEffect(() => {
    materials.current.update(look);
    const power = .5 + look.light;
    sky.intensity = 2.45 * power;
    key.intensity = 3.6 * power;
    fill.intensity = 1.25 * power;
    rim.intensity = 5.5 * power;
    edge.intensity = 4.2 * power;
  }, [portrait, look, sky, key, fill, rim, edge]);
  return null;
}

function DefaultLights() {
  useSceneObject(() => new HemisphereLight(0xfffaff, 0x847583, 1.8), []);
  useSceneObject(() => {
    const light = new DirectionalLight(0xfff2df, 2.1);
    light.position.set(-.55, .75, 1);
    return light;
  }, []);
  useSceneObject(() => {
    const rim = new DirectionalLight(0xb7d9ff, 2.5);
    rim.position.set(.9, .55, -.75);
    return rim;
  }, []);
  return null;
}

function RigScene({ model, camera, framing, onReady, idleEnabled, expression, stage, angle, lipSyncDriver }) {
  const started = useRef(false);
  useSceneAttachment(model.scene);
  const aspect = useThree(({ size }) => size.width / size.height);
  useLayoutEffect(() => { frameVoiceRig(camera, model, framing, angle, aspect); }, [camera, model, framing, angle, aspect]);
  const preview = expression != null;
  const idle = idleEnabled && (!preview || expression === 'idle' || expression === 'speech');
  useEffect(() => {
    if (preview) return undefined;
    const reset = () => {
      for (const { weights, dictionary } of model.parts) resetVoiceRigPose(weights, dictionary);
    };
    const off = subscribeVoiceRigSpeech(value => {
      if (value === NEUTRAL_RIG_POSE) reset();
    }, { driver: lipSyncDriver });
    return () => { off(); reset(); };
  }, [model, preview, lipSyncDriver]);
  useFrame(({ clock }, dt) => {
    const time = clock.elapsedTime;
    const speech = preview ? rehearsalPose(expression, time) : sampleVoiceRigSpeech();
    const learned = !preview && lipSyncDriver === 'callable-tiny' ? sampleVoiceRigCallableSpeech() : null;
    const mouth = blendCallableMouthPose(speech, learned);
    const blink = idle ? Math.max(0, 1 - Math.abs((time % 5.1) - 4.7) / .11) : 0;
    const target = blink ? { ...mouth, eyes_closed_l: blink, eyes_closed_r: blink } : mouth;
    for (const { weights, dictionary, scales } of model.parts) {
      interpolateVoiceRigPose(weights, dictionary, target, dt, scales);
    }
    if (model.head) {
      const thinking = stage === 'thinking' || stage === 'loading';
      const listening = stage === 'listening' || stage === 'capturing';
      const ease = 1 - Math.exp(-dt * 5);
      const yaw = thinking ? .13 : Math.sin(time * .72) * .05;
      const pitch = thinking ? -.055 : listening ? .035 : (speech.jaw_drop ?? 0) * .06;
      model.turnHead(idle ? pitch : 0, idle ? yaw : 0, idle && listening ? .045 : 0, ease);
    }
    if (!started.current) { started.current = true; onReady?.(); }
  });
  return null;
}

export default function VoiceRigCanvas({ model, framing, onReady, idleEnabled, expression, stage, portraitLook, angle, lipSyncDriver }) {
  // ThreeCanvas takes its camera only on mount. Pan and zoom the existing
  // camera in place, without fetching or parsing the model again.
  const camera = useMemo(() => new OrthographicCamera(), []);
  const look = useMemo(() => normalizePortraitLook(portraitLook), [portraitLook]);
  const studio = model.portrait && look.studio;
  const fit = useRef(null);
  useLayoutEffect(() => {
    if (!model.fitKeys?.length) return undefined;
    const edits = mountPortraitFit(model.fit);
    fit.current = edits;
    return () => { edits.dispose(); fit.current = null; };
  }, [model]);
  useLayoutEffect(() => {
    fit.current?.update(look.fit);
  }, [model, look.fit]);
  return (
    <ThreeCanvas camera={camera} gl={{ toneMapping: NoToneMapping }} dpr={[1, 1.5]}
      style={studio ? { background: 'radial-gradient(ellipse at 48% 42%, #424d60, #171d27 78%)' } : undefined}
      ariaLabel="3D call portrait">
      {studio ? <StudioLights portrait={model.portrait} look={look} /> : <DefaultLights />}
      <RigScene model={model} camera={camera} framing={framing} angle={angle} onReady={onReady}
        idleEnabled={idleEnabled} expression={expression} stage={stage} lipSyncDriver={lipSyncDriver} />
    </ThreeCanvas>
  );
}

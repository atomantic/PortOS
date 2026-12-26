/** Shared call and rehearsal renderer. Only the handset listens to assistant audio. */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { DirectionalLight, HemisphereLight, NoToneMapping, OrthographicCamera } from 'three';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { useFrame } from '../../lib/three/sceneContext.jsx';
import { useSceneAttachment, useSceneObject } from '../../lib/three/sceneObject.js';
import { interpolateVoiceRigPose, NEUTRAL_RIG_POSE, resetVoiceRigPose, weightsForViseme } from '../../lib/voiceRigMotion.js';
import { sampleVoiceRigFallback, subscribeVoiceRigSpeech } from '../../services/voiceRigAudio.js';
import { frameVoiceRig } from './voiceRigModel.js';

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

function RigScene({ model, camera, framing, onReady, idleEnabled, expression, stage }) {
  const pose = useRef(NEUTRAL_RIG_POSE);
  const lastPose = useRef(0);
  const started = useRef(false);
  const { rest } = model;
  useSceneAttachment(model.scene);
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
  useLayoutEffect(() => { frameVoiceRig(camera, model, framing); }, [camera, model, framing]);
  const preview = expression != null;
  const idle = idleEnabled && (!preview || expression === 'idle' || expression === 'speech');
  useEffect(() => {
    if (preview) return undefined;
    const reset = () => {
      for (const { weights, dictionary } of model.parts) resetVoiceRigPose(weights, dictionary);
    };
    const off = subscribeVoiceRigSpeech(value => {
      pose.current = value;
      lastPose.current = performance.now();
      if (value === NEUTRAL_RIG_POSE) reset();
    });
    return () => { off(); reset(); };
  }, [model, preview]);
  useFrame(({ clock }, dt) => {
    const time = clock.elapsedTime;
    // Release the last phoneme if analysis pauses, even mid-word.
    const fresh = performance.now() - lastPose.current < 200 && pose.current !== NEUTRAL_RIG_POSE;
    const speech = preview ? rehearsalPose(expression, time) : fresh ? pose.current : sampleVoiceRigFallback();
    const blink = idle ? Math.max(0, 1 - Math.abs((time % 5.1) - 4.7) / .11) : 0;
    const target = blink ? { ...speech, eyes_closed_l: blink, eyes_closed_r: blink } : speech;
    for (const { weights, dictionary, scales } of model.parts) {
      interpolateVoiceRigPose(weights, dictionary, target, dt, scales);
    }
    if (model.head) {
      const rotation = model.head.rotation;
      const thinking = stage === 'thinking' || stage === 'loading';
      const listening = stage === 'listening' || stage === 'capturing';
      const ease = 1 - Math.exp(-dt * 5);
      const yaw = thinking ? .13 : Math.sin(time * .72) * .05;
      const pitch = thinking ? -.055 : listening ? .035 : (speech.jaw_drop ?? 0) * .06;
      rotation.y += (rest.y + (idle ? yaw : 0) - rotation.y) * ease;
      rotation.x += (rest.x + (idle ? pitch : 0) - rotation.x) * ease;
      rotation.z += (rest.z + (idle && listening ? .045 : 0) - rotation.z) * ease;
    }
    if (!started.current) { started.current = true; onReady?.(); }
  });
  return null;
}

export default function VoiceRigCanvas({ model, framing, onReady, idleEnabled, expression, stage }) {
  // ThreeCanvas takes its camera only on mount. Pan and zoom the existing
  // camera in place, without fetching or parsing the model again.
  const camera = useMemo(() => new OrthographicCamera(), []);
  return (
    <ThreeCanvas camera={camera} gl={{ toneMapping: NoToneMapping }} dpr={[1, 1.5]}
      ariaLabel="3D call portrait">
      <RigScene model={model} camera={camera} framing={framing} onReady={onReady}
        idleEnabled={idleEnabled} expression={expression} stage={stage} />
    </ThreeCanvas>
  );
}

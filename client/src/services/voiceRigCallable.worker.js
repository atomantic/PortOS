/** Worker entry for the optional learned speech driver; never owns an audio node or microphone. */
import { createVoiceRigCallableProcessor } from '../lib/voiceRigCallableProcessor.js';
import { loadVoiceRigCallableRuntime } from './voiceRigCallableRuntime.js';

const initialize = loadVoiceRigCallableRuntime().then(runtime => {
  const process = createVoiceRigCallableProcessor(runtime);
  self.postMessage({ event: 'ready' });
  return process;
});
void initialize.catch(() => self.postMessage({ event: 'failed' }));

let busy = false;
self.onmessage = async ({ data }) => {
  if (data?.event !== 'pcm') return;
  if (busy) { self.postMessage({ event: 'failed' }); return; }
  busy = true;
  try {
    const process = await initialize;
    const frames = await process(data);
    self.postMessage({ event: 'result', epoch: data.epoch, frames }, frames.map(frame => frame.weights.buffer));
  } catch { self.postMessage({ event: 'failed' }); }
  finally { busy = false; }
};

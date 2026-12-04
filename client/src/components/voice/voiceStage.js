/** The voice widget stage to rest in after a turn, written once so every path that ends a turn settles the same way. */

import { isContinuous, isWebSpeechCapturing } from '../../services/voiceClient';

/** Stages in which the microphone is live and the user may be talking. */
export const ACTIVE_STAGES = new Set(['listening', 'capturing', 'handsfree']);

/** Where the widget rests between turns: still listening, live in hands-free mode, or idle. */
export const restStage = ({ handsFree, webSpeechCapturing }) => {
  if (webSpeechCapturing) return 'listening';
  return handsFree ? 'handsfree' : 'idle';
};

/** The resting stage for the capture mode running now. */
export const currentRestStage = () => restStage({ handsFree: isContinuous(), webSpeechCapturing: isWebSpeechCapturing() });

/** Settle a finished turn: a stage with a live mic is kept, anything else rests by the current capture mode. */
export const settleStage = (current) => (ACTIVE_STAGES.has(current) ? current : currentRestStage());

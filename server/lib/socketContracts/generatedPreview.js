/** Isolated generated-preview session Socket.IO contracts (playback calibration lives in voice.js). */

import { closeSchema, commandSchema, openSchema, seekSchema } from './generatedPreviewSchemas.js';
import { input, output, shape } from './shared.js';

const str = { type: 'string' };
const uuid = { type: 'string', format: 'uuid' };

export const GENERATED_PREVIEW_SOCKET_CONTRACTS = {
  'generated-preview:open': input(openSchema, 'Start an isolated preview session for a music video, code video or code animation.'),
  'generated-preview:seek': input(seekSchema, 'Seek the preview to a time; a newer generation supersedes older seeks.'),
  'generated-preview:command': input(commandSchema, 'Apply a film look or title card, or start a recording, in the open preview.'),
  'generated-preview:close': input(closeSchema, 'Close a pending open request or an open session.'),

  'generated-preview:opened': output('The session is running; frames follow.', shape({
    requestId: uuid, sessionId: uuid, kind: { type: 'string', enum: ['music-video', 'music-video-code', 'code-animation'] },
    width: { type: 'integer' }, height: { type: 'integer' }, fps: { type: 'number' }, durationSec: { type: 'number' },
    revision: str, audio: { type: 'string', enum: ['none', 'ready', 'unavailable'] },
    playback: { type: 'object' }, playbackFallback: { type: 'object' }, unsupportedEffects: { type: 'array', items: str },
  }, ['requestId', 'sessionId', 'kind', 'width', 'height', 'fps', 'durationSec', 'revision', 'audio'], { additionalProperties: true })),
  'generated-preview:frame': output('One JPEG frame of the isolated page, base64 encoded.', shape({
    requestId: uuid, sessionId: uuid, generation: { type: 'integer', minimum: 0 },
    mime: { type: 'string', enum: ['image/jpeg'] }, data: str,
  }, ['requestId', 'sessionId', 'mime', 'data'], { additionalProperties: true })),
  'generated-preview:event': output('A page event, canvas lens report or page error relayed from the isolated page.', shape({
    requestId: uuid, sessionId: uuid, type: str,
  }, ['requestId', 'sessionId'], { additionalProperties: true })),
  'generated-preview:recording': output('Progress of saving a requested recording to Media History.', shape({
    requestId: uuid, sessionId: uuid, status: { type: 'string', enum: ['saving', 'saved', 'failed'] },
    video: shape({ id: str, filename: str, url: str, durationSec: { type: ['number', 'null'] } }, ['id', 'filename', 'url']),
    message: str,
  }, ['requestId', 'sessionId', 'status'])),
  'generated-preview:closed': output('The session ended.', shape({ sessionId: uuid, reason: str }, ['sessionId', 'reason'])),
  'generated-preview:error': output('A preview request failed; `requestId` echoes the request when it was readable.', shape({
    requestId: { type: ['string', 'null'] }, sessionId: { type: ['string', 'null'] }, code: str, message: str,
  }, ['message'])),
  'generated-preview:unavailable': output('Isolated preview cannot run on this host; generated HTML is not run in the browser.', shape({
    requestId: uuid, code: str, message: str,
  }, ['requestId', 'code', 'message'])),
};

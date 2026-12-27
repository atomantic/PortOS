/** Voice turn, call-host, meeting-capture, UI-control and proactive-output Socket.IO contracts. */

import {
  voiceDebugTimingSchema,
  voiceDictationSetSchema,
  voiceImageAttachSchema,
  voiceImageRemoveSchema,
  voiceInterruptSchema,
  voiceScreenshotResultSchema,
  voiceTextSchema,
  voiceUiIndexSchema,
  voiceUiReadResponseSchema,
  voiceVisionStateSchema,
} from '../voice/socketValidation.js';
import { input, output, shape, signal } from './shared.js';

const binary = { type: 'string', format: 'binary' };
const str = { type: 'string' };
const nullableStr = { type: ['string', 'null'] };
const turnId = { type: 'string', description: 'Client- or server-chosen turn id echoed so the browser can tell a stale frame from the current turn.' };

const hostState = (extra = {}) => shape({
  state: str,
  active: { type: 'boolean' },
  hostAttached: { type: 'boolean' },
  startedAt: { type: ['integer', 'null'] },
  endedReason: nullableStr,
  turns: { type: 'integer', minimum: 0 },
  error: { ...str, description: 'Why an attach or start was refused (for example host-taken, capture-active, call-active).' },
  ...extra,
}, ['state', 'active', 'hostAttached']);

const uiTarget = {
  target: shape({ ref: { type: 'number' }, label: str }, ['ref'], { description: 'Element from the last voice:ui:index.', additionalProperties: true }),
};

export const VOICE_TURN_SOCKET_CONTRACTS = {
  'voice:turn': Object.freeze({
    direction: 'client-to-server',
    summary: 'One recorded spoken utterance (8 MB cap) to transcribe and answer through the Voice pipeline.',
    payloadSchema: shape({ audio: binary, mimeType: { ...str, maxLength: 64 }, turnId }, ['audio']),
  }),
  'voice:text': input(voiceTextSchema, 'One typed or pre-transcribed utterance (4000 character cap) to answer through the Voice pipeline.'),
  'voice:interrupt': input(voiceInterruptSchema, 'Stop the current reply; `bargeIn` keeps the cut-off turn\'s unanswered words for the next turn.'),
  'voice:reset': signal('Abort the turn, clear conversation history and turn dictation off.'),
  'voice:dictation:set': input(voiceDictationSetSchema, 'Turn Daily Log dictation on or off for an ISO date.'),
  'voice:ui:index': input(voiceUiIndexSchema, 'Current page DOM index (bounded element list, optional visible text) the voice tools act on.'),
  'voice:screenshot:result': input(voiceScreenshotResultSchema, 'Reply to voice:screenshot:request with a base64 image data URL, or null when capture failed.'),
  'voice:ui:read-response': input(voiceUiReadResponseSchema, 'Reply to voice:ui:read-request with the visible page text, or null.'),
  'voice:image:attach': input(voiceImageAttachSchema, 'Attach an uploaded image or a snapshot of the shared tab; it is described before the next turn.'),
  'voice:image:remove': input(voiceImageRemoveSchema, 'Remove one pending attached image.'),
  'voice:vision:state': input(voiceVisionStateSchema, 'Whether the browser tab is currently being shared with the voice agent.'),
  'voice:debug:timing': input(voiceDebugTimingSchema, 'Turn per-stage turn timing lines on or off for this socket.'),
  'voice:output:available': signal('This tab can play proactive voice output.'),
  'voice:output:claim': signal('This tab became the active one and claims proactive voice output.'),
  'voice:call:attach': signal('Claim the FaceTime call host slot for this tab.'),
  'voice:call:detach': signal('Release the call host slot.'),
  'voice:call:hangup': signal('End the active call from any tab.'),
  'voice:call:audio': Object.freeze({
    direction: 'client-to-server',
    summary: '16 kHz mono Int16 PCM frame (64 KB cap) read from the call or capture input device.',
    payloadSchema: shape({ pcm: binary }, ['pcm']),
  }),
  'voice:capture:start': signal('Claim the host slot and start meeting capture.'),
  'voice:capture:stop': signal('Finalize buffered speech, write the transcript and release the capture host.'),
  'voice:realtime:start': signal('Open a realtime speech-to-speech call for this socket.'),
  'voice:realtime:stop': signal('Close the realtime call.'),

  'voice:error': output('A voice stage failed or was refused.', shape({
    stage: str, message: str, turnId, code: { ...str, description: 'HOST_CONTROL_FORBIDDEN or REALTIME_ACTIVE when set.' },
  }, ['message'])),
  'voice:idle': output('The turn ended and the client returns to idle.', shape({
    reason: str, turnId,
  }, ['reason'])),
  'voice:transcript': output('Recognized (or typed) user text for the turn.', shape({
    turnId, text: str, latencyMs: { type: 'number' },
    source: { type: 'string', enum: ['text'], description: 'Present for typed input that skipped speech recognition.' },
    inputSource: str,
  }, ['text'], { description: 'Spoken transcripts also carry speech-recognition detail fields.', additionalProperties: true })),
  'voice:llm:loading': output('The language model is not resident and is loading before its first token.', shape({ model: str }, ['model'])),
  'voice:llm:delta': output('One streamed chunk of the reply text.', shape({ turnId, delta: str }, ['delta'])),
  'voice:llm:done': output('The full reply text for the turn.', shape({
    turnId, text: str, model: str, ttfbMs: { type: ['number', 'null'] },
  }, ['text'])),
  'voice:tts:audio': output('One synthesized reply sentence as a WAV buffer.', shape({
    sentence: str, wav: binary, latencyMs: { type: 'number' },
  }, ['sentence', 'wav'])),
  'voice:tts:cancel': output('Drop queued reply audio.', shape({ reason: str }, ['reason'])),
  'voice:speak': output('Proactive spoken line for the active output tab.', shape({
    sentence: str, wav: binary, latencyMs: { type: 'number' }, priority: str, source: str, ts: { type: 'integer' },
  }, ['sentence', 'wav'], { additionalProperties: true })),
  'voice:dictation': output('Daily Log dictation mode after a change.', shape({
    enabled: { type: 'boolean' }, date: nullableStr,
  }, ['enabled'])),
  'voice:dailyLog:appended': output('A dictated segment was appended to a Daily Log entry; the client patches local state.', shape({
    date: str, text: str, segment: { type: ['object', 'null'] }, segmentCount: { type: 'integer', minimum: 0 }, updatedAt: { type: ['string', 'null'] },
  }, ['date', 'text', 'segmentCount'])),
  'voice:image': output('State of one attached image chip.', shape({
    id: str, source: { type: 'string', enum: ['upload', 'tab'] }, name: str,
    status: { type: 'string', enum: ['analyzing', 'ready', 'sent', 'error', 'dropped', 'removed'] },
    model: nullableStr, text: nullableStr, error: nullableStr,
  }, ['id', 'status'])),
  'voice:navigate': output('Voice tool asked the client to navigate.', shape({ path: str }, ['path'])),
  'voice:ui:click': output('Voice tool asked the client to click an indexed element.', shape(uiTarget, ['target'])),
  'voice:ui:fill': output('Voice tool asked the client to fill an indexed field.', shape({ ...uiTarget, value: { type: ['string', 'number'] } }, ['target'])),
  'voice:ui:select': output('Voice tool asked the client to choose an option.', shape({ ...uiTarget, option: str }, ['target'])),
  'voice:ui:check': output('Voice tool asked the client to set a checkbox.', shape({ ...uiTarget, checked: { type: 'boolean' } }, ['target'])),
  'voice:ui:read-request': output('Ask the client for the visible page text.', shape({ requestId: str }, ['requestId'])),
  'voice:screenshot:request': output('Ask the client for a screenshot of the shared tab.', shape({ requestId: str, refusePrivate: { type: 'boolean' } }, ['requestId'])),
  'voice:output:primary': output('This tab is the recipient of proactive voice output.', shape({ primary: { type: 'boolean' } }, ['primary'])),
  'voice:output:detached': output('Another tab claimed proactive voice output.', shape({ reason: str }, ['reason'])),
  'voice:call:state': output('Call host state broadcast (or the reason an attach was refused).', hostState({
    physicalDisconnect: { type: ['boolean', 'null'] },
  })),
  'voice:call:tts': output('Call reply audio, addressed to the call host so it plays into the call.', shape({
    sentence: str, wav: binary, latencyMs: { type: 'number' },
  }, ['sentence', 'wav'])),
  'voice:capture:state': output('Meeting capture state broadcast (or the reason a start was refused).', hostState()),
};

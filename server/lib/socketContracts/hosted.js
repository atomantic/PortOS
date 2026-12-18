/** FableLoom QR-hosted play session Socket.IO contracts (`/fableloom-hosted` namespace). */

import {
  hostedAudioTargetSchema,
  hostedEpisodeSwitchSchema,
  hostedPlaybackUpdateSchema,
  hostedSpeechDoneSchema,
  hostedTextTurnSchema,
} from '../fableLoom/fableLoomValidation.js';
import { input, output, shape, signal } from './shared.js';

const binary = { type: 'string', format: 'binary' };
const str = { type: 'string' };

export const HOSTED_SOCKET_CONTRACTS = {
  'hosted:playback:update': input(hostedPlaybackUpdateSchema, 'Host reports the current node, playback phase and active hold index; broadcast back as hosted:session:sync.'),
  'hosted:audio:target': input(hostedAudioTargetSchema, 'Host picks which device plays spoken audio.'),
  'hosted:episode:switch': input(hostedEpisodeSwitchSchema, 'Host advanced to another episode; re-bind this hosted session to it.'),
  'hosted:session:end': signal('Host ends the hosted session for every device.'),
  'hosted:mic:start': signal('Audience device starts listening; resets the buffered utterance.'),
  'hosted:mic:frame': Object.freeze({
    direction: 'client-to-server',
    summary: 'One binary microphone chunk (64 KB cap) buffered until hosted:mic:stop.',
    payloadSchema: binary,
  }),
  'hosted:mic:stop': Object.freeze({
    direction: 'client-to-server',
    summary: 'Audience device finished speaking; optionally carries the complete recording (8 MB cap) in place of the buffered chunks.',
    payloadSchema: { ...binary, description: 'Optional complete utterance; omitted to use the chunks sent through hosted:mic:frame.' },
  }),
  'hosted:turn:text': input(hostedTextTurnSchema, 'Audience device sends a typed turn instead of speaking.'),
  'hosted:speech:done': input(hostedSpeechDoneSchema, 'The playback device finished, failed or aborted the narration of a turn; role and socket come from the connection.'),
  'hosted:turn:abort': signal('Abandon the turn in progress.'),

  'hosted:session:sync': output('Public hosted session snapshot, sent on connect and after each authoritative change.', shape({
    id: str, runtimeVersion: str, loomId: str, episodeId: str,
    universeId: { type: ['string', 'null'] }, status: str,
    audioTarget: { type: 'string', enum: ['host', 'audience'] },
    currentNodeId: { type: ['string', 'null'] },
    playbackPhase: { type: ['string', 'null'], enum: ['entry', 'hold', 'exit', 'ended', null] },
    activeHoldIndex: { type: ['integer', 'null'] },
    turnPhase: { type: 'string', enum: ['idle', 'listening', 'thinking', 'speaking', 'ended'] },
    transcript: { type: 'array', items: { type: 'object' } },
    hasHostConnected: { type: 'boolean' }, hasAudienceConnected: { type: 'boolean' },
    createdAt: { type: ['string', 'number'] }, expiresAt: { type: ['string', 'number'] },
  }, ['id', 'loomId', 'episodeId', 'status', 'audioTarget', 'turnPhase', 'hasHostConnected', 'hasAudienceConnected'])),
  'hosted:peer:status': output('Which roles are connected to the session room.', shape({
    hasHostConnected: { type: 'boolean' }, hasAudienceConnected: { type: 'boolean' },
    role: { type: 'string', enum: ['host', 'audience'], description: 'The role that just connected.' },
    disconnectedRole: { type: 'string', enum: ['host', 'audience'], description: 'The role that just disconnected.' },
  }, ['hasHostConnected', 'hasAudienceConnected'])),
  'hosted:turn:phase': output('The turn moved to a new phase; `idle` carries the reason a turn ended early.', shape({
    phase: { type: 'string', enum: ['idle', 'listening', 'thinking', 'speaking'] },
    turnId: str, reason: str, text: { ...str, description: 'Narration to speak, present on `speaking`.' },
  }, ['phase'], { additionalProperties: true })),
  'hosted:error': output('A hosted request or turn failed.', shape({
    code: str, message: str, count: { type: ['integer', 'null'] }, maxLength: { type: 'integer' },
  }, ['code', 'message'])),
};

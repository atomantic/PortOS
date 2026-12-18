/** Voice mode, realtime audio, and spoken document preview Socket.IO contracts. */

import { voiceSourceCardsSchema } from '../voice/sourceCards.js';
import { zodToOpenApiSchema } from '../apiContractSchemas.js';
import { generatedPreviewPlaybackSchema } from '../generatedPreviewPlaybackSchema.js';
import { input } from './shared.js';
import {
  voiceRealtimeCutSchema,
  voiceRealtimeInterruptSchema,
} from '../socketValidation.js';

export const VOICE_SOCKET_CONTRACTS = {
  'voice:avatar:changed': { direction: 'server-to-client', summary: 'Invalidate the machine-local Voice Call avatar runtime status; no payload.' },
  'voice:avatar:library:changed': { direction: 'server-to-client', summary: 'Invalidate the Voice Call avatar library (Avatars collection and channel assignments); no payload.' },
  'voice:llm:residency:changed': { direction: 'server-to-client', summary: 'Invalidate the Voice LLM residency badge when a warm-up starts or finishes loading the model; no payload.' },
  'voice:config:changed': { direction: 'server-to-client', summary: 'Full Voice config projection after a settings change (Voice mode, realtime model size and install path); the panel refetches realtime status.', payloadSchema: { type: 'object', properties: {
    enabled: { type: 'boolean' }, hotkey: { type: 'string' },
    vad: { type: 'object' }, stt: { type: 'object' }, llm: { type: 'object' }, tts: { type: 'object' },
  } } },
  'voice:conversationalGemma:changed': { direction: 'server-to-client', summary: 'Invalidate the machine-local Conversational Gemma 4 31B llama.cpp setup status; no payload.' },
  'voice:theme': {
    direction: 'server-to-client',
    summary: 'Apply a voice-requested PortOS interface theme or day/night mode switch in the active client.',
    payloadSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        themeId: { type: 'string' },
        family: { type: 'string', enum: ['classic', 'glass', 'terminal', 'blueprint', 'kestrel'] },
        mode: { type: 'string', enum: ['day', 'night'] },
        toggle: { type: 'boolean' },
        turnId: { type: 'string', description: 'The voice turn that asked for the switch.' },
      },
    },
  },
  'voice:transceiver': {
    direction: 'server-to-client',
    summary: 'Apply a voice-requested transceiver overlay or shell chrome action in the active client.',
    payloadSchema: {
      type: 'object',
      required: ['action'],
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['minimize', 'show', 'hide', 'mute', 'unmute', 'channel', 'command_palette', 'sidebar_collapse', 'sidebar_expand', 'sidebar_toggle'],
        },
        channel: { type: 'integer', minimum: 1, maximum: 6 },
        turnId: { type: 'string', description: 'The voice turn that asked for the action.' },
      },
    },
  },
  'voice:timing': {
    direction: 'server-to-client',
    summary: 'One Voice turn stage timing line, sent only while the socket turned on the Voice Call timing debug.',
    payloadSchema: {
      type: 'object', required: ['turnId', 'label', 'ms'], additionalProperties: false,
      properties: { turnId: { type: 'string' }, label: { type: 'string' }, ms: { type: 'integer' } },
    },
  },
  'voice:tool': {
    direction: 'server-to-client',
    summary: 'A Voice tool result for a server turn, with optional host-resolved record links.',
    payloadSchema: {
      type: 'object', required: ['turnId', 'name', 'args', 'result'], additionalProperties: false,
      properties: {
        turnId: { type: 'string' }, name: { type: 'string' }, args: {}, result: {},
        sourceCards: zodToOpenApiSchema(voiceSourceCardsSchema),
      },
    },
  },
  'voice:qwen3:install-changed': { direction: 'server-to-client', summary: 'Invalidate the operator’s local Qwen3-TTS install status; no payload.' },
  'voice:realtime:install-changed': { direction: 'server-to-client', summary: 'Invalidate the operator’s local Sophon install status; no payload.' },
  'voice:realtime:state': {
    direction: 'server-to-client',
    summary: 'Lifecycle state of the socket’s realtime speech-to-speech Voice call.',
    payloadSchema: {
      type: 'object', required: ['active'], additionalProperties: false,
      properties: {
        active: { type: 'boolean' },
        loading: { type: 'boolean' },
        reason: { type: 'string', enum: ['hangup', 'sidecar-closed'] },
        error: { type: 'string' },
        code: { type: 'string' },
      },
    },
  },
  'voice:realtime:audio': Object.freeze({
    'client-to-server': Object.freeze({
      direction: 'client-to-server',
      summary: 'Streamed 16 kHz mono PCM16 microphone audio frame from the browser to the realtime voice sidecar, with optional speaker playback reference.',
      payloadSchema: {
        type: 'object', required: ['pcm'], additionalProperties: false,
        properties: {
          pcm: { type: 'string', format: 'binary' },
          far: { type: 'string', format: 'binary' },
        },
      },
    }),
    'server-to-client': Object.freeze({
      direction: 'server-to-client',
      summary: 'Streamed 24 kHz mono PCM16 reply audio chunk from the realtime voice sidecar.',
      payloadSchema: {
        type: 'object', required: ['pcm', 'sampleRate', 'replyId'], additionalProperties: false,
        properties: { pcm: { type: 'string', format: 'binary' }, sampleRate: { type: 'integer' }, replyId: { type: ['string', 'null'] } },
      },
    }),
  }),
  'voice:realtime:interrupt': Object.freeze({
    'client-to-server': input(
      voiceRealtimeInterruptSchema,
      'Client interrupted the active realtime voice reply, optionally reporting which reply was playing and how many seconds were heard.',
    ),
    'server-to-client': Object.freeze({
      direction: 'server-to-client',
      summary: 'User barged in; client drops the buffered audio of that reply (all reply audio when replyId is null).',
      payloadSchema: {
        type: 'object', required: ['replyId'], additionalProperties: false,
        properties: { replyId: { type: ['string', 'null'] } },
      },
    }),
  }),
  'voice:realtime:onset': {
    direction: 'server-to-client',
    summary: 'User started speaking after the realtime voice finished generating this reply; the client stops it if it is still playing.',
    payloadSchema: {
      type: 'object', required: ['replyId'], additionalProperties: false,
      properties: { replyId: { type: 'string' } },
    },
  },
  'voice:realtime:reply': {
    direction: 'server-to-client',
    summary: 'Spoken transcript of a completed or interrupted realtime voice reply.',
    payloadSchema: {
      type: 'object', required: ['text', 'cancelled', 'replyId'], additionalProperties: false,
      properties: { text: { type: 'string' }, cancelled: { type: 'boolean' }, replyId: { type: ['string', 'null'] } },
    },
  },
  'voice:realtime:cut': input(voiceRealtimeCutSchema, 'The client stopped a realtime reply after playedS seconds of it played; the voice trims its history to what was heard.'),
  'voice:realtime:delegate': {
    direction: 'server-to-client',
    summary: 'Realtime voice handed a lookup or action to the PortOS Voice tool pipeline.',
    payloadSchema: {
      type: 'object', required: ['callId', 'task'], additionalProperties: false,
      properties: { callId: { type: 'string' }, task: { type: 'string' } },
    },
  },
  'voice:realtime:result': {
    direction: 'server-to-client',
    summary: 'Tool-pipeline result returned to the realtime voice for its follow-up spoken reply.',
    payloadSchema: {
      type: 'object', required: ['callId', 'task', 'text'], additionalProperties: false,
      properties: {
        callId: { type: 'string' }, task: { type: 'string' }, text: { type: 'string' },
        sourceCards: zodToOpenApiSchema(voiceSourceCardsSchema),
      },
    },
  },
  'voice:realtime:event': {
    direction: 'server-to-client',
    summary: 'Forwarded realtime sidecar lifecycle event (first_audio, barge_in, reply_start, merge_abort, error).',
    payloadSchema: {
      type: 'object', required: ['ev', 'afterSilenceS', 'followup'], additionalProperties: false,
      properties: {
        ev: { type: 'string', enum: ['first_audio', 'barge_in', 'reply_start', 'merge_abort', 'error'] },
        afterSilenceS: { type: ['number', 'null'] },
        followup: { type: 'boolean' },
      },
    },
  },
  'generated-preview:playback': input(generatedPreviewPlaybackSchema, 'Calibrate or control an advertised cooperative document preview; audio remains in the client.'),
  'generated-preview:playback-state': {
    direction: 'server-to-client',
    summary: 'Correlated preview clock, preparation, playback and synchronization result.',
    payloadSchema: {
      type: 'object', required: ['requestId', 'sessionId', 'action'],
      properties: {
        requestId: { type: 'string', format: 'uuid' }, sessionId: { type: 'string', format: 'uuid' },
        action: { type: 'string', enum: ['clock', 'prepare', 'play', 'sync'] },
        probeId: { type: 'integer', minimum: 0 }, clientTime: { type: 'number' }, workerTime: { type: 'number' },
        epoch: { type: 'integer', minimum: 0 }, sequence: { type: 'integer', minimum: 0 },
        status: { type: 'string', enum: ['ready', 'playing', 'accepted', 'stale', 'resync-required', 'error'] },
        message: { type: 'string' },
        reason: { type: 'string', enum: ['controls', 'clock'] },
      },
    },
  },
  'voice-designs:changed': {
    direction: 'server-to-client', summary: 'A Creative Catalog voice design changed; refetch the authenticated library.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'voice-studio:changed': {
    direction: 'server-to-client', summary: 'Voice library or runtime setup changed; refetch authenticated state.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice:fine-tune:updated': {
    direction: 'server-to-client',
    summary: 'One voice fine-tuning job after a status change, a sealed checkpoint, or throttled training progress.',
    payloadSchema: {
      type: 'object',
      required: ['profileId', 'job'],
      properties: {
        profileId: { type: 'string' },
        job: {
          type: 'object',
          required: ['id', 'profileId', 'status', 'checkpoints'],
          properties: {
            id: { type: 'string', format: 'uuid' },
            profileId: { type: 'string' },
            status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled', 'interrupted'] },
            progress: { type: ['number', 'null'] },
            step: { type: ['integer', 'null'] },
            totalSteps: { type: ['integer', 'null'] },
            error: { type: ['string', 'null'] },
            processActive: { type: 'boolean' },
            checkpoints: { type: 'array', items: { type: 'object' } },
          },
        },
      },
    },
  },
};

/**
 *  Runtime-backed payload contracts for modeled Socket.IO events.
 *
 * Payload contracts for modeled Socket.IO events, reusing live Zod validation for inbound events and
 * documenting public outbound snapshots.
 */

import { continuityReportSchema } from './continuityValidation.js';
import { voiceSourceCardsSchema } from './voice/sourceCards.js';
import { zodToOpenApiSchema } from './apiContractSchemas.js';
import { generatedPreviewPlaybackSchema } from './generatedPreviewPlaybackSchema.js';
import {
  appDeployCancelSchema,
  appDeployCompleteSchema,
  appDeploySchema,
  appStandardizeSchema,
  appUpdateSchema,
  detectStartSchema,
  errorRecoverSchema,
  itermInputSchema,
  itermSessionRefSchema,
  logsSubscribeSchema,
  logsUnsubscribeSchema,
  shellAttachSchema,
  shellCdSchema,
  shellInputSchema,
  shellResizeSchema,
  shellStopSchema,
  standardizeStartSchema,
  voiceRealtimeCutSchema,
  voiceRealtimeInterruptSchema,
} from './socketValidation.js';

const brainScheduleError = {
  type: ['object', 'null'],
  properties: {
    at: { type: 'string', format: 'date-time' },
    code: { type: 'string' },
    message: { type: 'string' },
  },
  required: ['at', 'code', 'message'],
  additionalProperties: false,
};

const input = (schema, summary) => Object.freeze({
  direction: 'client-to-server',
  summary,
  payloadSchema: zodToOpenApiSchema(schema),
});

const loomRunSnapshot = (production) => Object.freeze({
  direction: 'server-to-client',
  summary: 'Revisioned public FableLoom run snapshot after an authoritative transition; no runtime handles.',
  payloadSchema: {
    type: 'object',
    required: ['id', 'loomId', 'status', 'revision', 'createdAt', 'updatedAt', ...(production ? ['episodeId', 'attempt', 'assets', 'summary'] : [])],
    properties: {
      id: { type: 'string' },
      loomId: { type: 'string' },
      ...(production ? { episodeId: { type: 'string' }, attempt: { type: 'integer' }, assets: { type: 'array', items: { type: 'object' } }, summary: { type: 'object' } } : {}),
      status: { type: 'string', enum: production ? ['in_progress', 'completed', 'failed', 'canceled'] : ['running', 'canceling', 'completed', 'paused', 'failed', 'canceled'] },
      revision: { type: 'integer' },
      createdAt: { type: 'string' },
      updatedAt: { type: 'string' },
    },
  },
});

const softwareJobProperties = {
  event: { type: 'string', enum: ['start', 'progress', 'complete', 'error'] },
  kind: { type: 'string' },
  message: { type: 'string' },
  jobId: { type: 'string' },
  startedAt: { type: 'string', format: 'date-time' },
  sequence: { type: 'integer', minimum: 1 },
  code: { type: 'string' },
};
const softwareJobRequired = ['event', 'kind', 'message', 'jobId', 'startedAt', 'sequence'];
const softwareStepProperties = {
  step: { type: 'string' },
  status: { type: 'string' },
};
const softwareProgress = (summary, properties = {}, required = []) => ({
  direction: 'server-to-client',
  summary,
  payloadSchema: {
    type: 'object',
    required: [...softwareJobRequired, ...required],
    properties: { ...softwareJobProperties, ...properties },
  },
});
const runtimeUpdateProperties = {
  ...softwareStepProperties,
  message: { type: 'string' },
  timestamp: { type: 'integer' },
};
const runtimeJobProgress = softwareProgress('Node.js and pm2 job output.', runtimeUpdateProperties, ['step', 'status', 'timestamp']);

const genLifecycleContract = (summary, properties = {}, required = ['generationId']) => ({
  direction: 'server-to-client',
  summary,
  payloadSchema: { type: 'object', required, properties: { generationId: { type: 'string' }, ...properties } },
});
const batchOutputs = { results: { type: 'array', items: { type: 'object' } } };
const genLifecycleContracts = Object.fromEntries(['image-gen', 'video-gen', 'audio-gen'].flatMap(prefix => [
  [`${prefix}:started`, genLifecycleContract('The media job started.')],
  [`${prefix}:progress`, genLifecycleContract('Runner progress or timing metadata.', {
    totalSteps: { type: 'number' }, etaMs: { type: ['number', 'null'] },
  })],
  [`${prefix}:completed`, genLifecycleContract('Final media result. Queue jobs include the SSE complete result fields.', {
    filename: { type: 'string' }, finishedVariant: { type: 'object' }, verification: { type: 'object' },
  }, prefix === 'image-gen' ? [] : ['generationId'])],
  [`${prefix}:failed`, genLifecycleContract('The media job failed.', { error: { type: 'string' }, ...batchOutputs }, ['generationId', 'error'])],
  [`${prefix}:canceled`, genLifecycleContract('The media job was canceled.', batchOutputs)],
]));

const syncProgressPhase = (phase, fields = {}) => ({
  type: 'object',
  required: ['phase', 'peerId', ...Object.keys(fields)],
  properties: { phase: { const: phase }, peerId: { type: 'string' }, ...fields },
});

export const SOCKET_EVENT_CONTRACTS = Object.freeze({
  'sync:progress': Object.freeze({
    direction: 'server-to-client',
    summary: 'Peer sync lifecycle in the operator-only instances room. Completion reports persisted cursor metadata, or a null cursor if persistence failed.',
    payloadSchema: {
      oneOf: [
        syncProgressPhase('start'),
        syncProgressPhase('applied', { category: { type: 'string' }, applied: { type: 'integer' } }),
        syncProgressPhase('complete', {
          totalApplied: { type: 'integer' },
          error: { type: ['string', 'null'] },
          cursor: {
            type: ['object', 'null'],
            required: ['lastSyncAt', 'lastSyncError', 'lastSyncSucceeded'],
            additionalProperties: false,
            properties: {
              lastSyncAt: { type: ['string', 'null'], format: 'date-time' },
              lastSyncError: { type: ['string', 'null'] },
              lastSyncSucceeded: { type: 'boolean' },
              brainSeq: { type: 'integer' },
              brainChecksum: { type: 'string' },
              brainChecksumTypes: { type: 'string' },
              memorySeq: { type: 'string' },
              memoryIncludesDeletions: { type: 'boolean' },
              catalogSeqs: { type: 'object', additionalProperties: { type: 'string' } },
              checksums: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
            },
          },
        }),
      ],
    },
  }),
  ...genLifecycleContracts,
  'software:blender': softwareProgress('Managed Blender installation output.', {
    ...softwareStepProperties, version: { type: 'string' },
  }, ['step', 'status', 'version']),
  'software:homebrew': softwareProgress('Homebrew upgrade and repair output.', {
    ...softwareStepProperties, name: { type: ['string', 'null'] },
  }, ['step', 'status', 'name']),
  'ytdlp:update': softwareProgress('yt-dlp installation and update output.'),
  'portos:update:step': {
    direction: 'server-to-client',
    summary: 'PortOS self-update, Node.js and pm2 progress. Node.js and pm2 jobs include job identity and a terminal outcome.',
    payloadSchema: {
      anyOf: [runtimeJobProgress.payloadSchema, {
        type: 'object',
        required: ['step', 'status', 'message', 'timestamp'],
        properties: runtimeUpdateProperties,
        additionalProperties: false,
      }],
    },
  },
  'localLlm:progress': {
    direction: 'server-to-client',
    summary: 'Local LLM operation output. Background Ollama upgrades include job identity and a terminal outcome.',
    payloadSchema: {
      anyOf: [softwareProgress('Ollama upgrade output.').payloadSchema, {
        type: 'object',
        properties: { event: { type: 'string' }, message: { type: 'string' } },
        not: { required: ['jobId'] },
      }],
    },
  },
  'continuity:report': {
    direction: 'server-to-client',
    summary: 'Continuity findings for a completed clip.',
    payloadSchema: zodToOpenApiSchema(continuityReportSchema),
  },
  'sharing:watcher:changed': {
    direction: 'server-to-client',
    summary: 'Watch health for a registered share bucket, including the next retry when scheduled.',
    payloadSchema: {
      type: 'object',
      required: ['bucketId', 'watch'],
      additionalProperties: false,
      properties: {
        bucketId: { type: 'string' },
        watch: {
          type: 'object',
          required: ['status', 'code', 'failedAt', 'nextRetryAt'],
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['attached', 'failed', 'detached'] },
            code: { type: ['string', 'null'] },
            failedAt: { type: ['string', 'null'], format: 'date-time' },
            nextRetryAt: { type: ['string', 'null'], format: 'date-time' },
          },
        },
      },
    },
  },
  'voice:avatar:changed': { direction: 'server-to-client', summary: 'Invalidate the machine-local Voice Call avatar runtime status; no payload.' },
  'voice:avatar:library:changed': { direction: 'server-to-client', summary: 'Invalidate the Voice Call avatar library (Avatars collection and channel assignments); no payload.' },
  'voice:llm:residency:changed': { direction: 'server-to-client', summary: 'Invalidate the Voice LLM residency badge when a warm-up starts or finishes loading the model; no payload.' },
  'voice:config:changed': { direction: 'server-to-client', summary: 'Full Voice config projection after a settings change (Voice mode, realtime model size and install path); the panel refetches realtime status.' },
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
  'x:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the X account list and resources for the affected account, or all accounts if omitted.',
    payloadSchema: {
      type: 'object', additionalProperties: false,
      properties: { accountId: { type: 'string' } },
    },
  },
  'stacker-news:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the Stacker News account list and resources for the affected account, or all accounts if omitted.',
    payloadSchema: {
      type: 'object', additionalProperties: false,
      properties: { accountId: { type: 'string' } },
    },
  },
  'messages:sync:completed': {
    direction: 'server-to-client',
    summary: 'Account cache persisted after sync; visible inbox consumers reconcile a bounded summary page. No message bodies.',
    payloadSchema: {
      type: 'object', required: ['accountId', 'newMessages', 'pruned', 'status'], additionalProperties: false,
      properties: {
        accountId: { type: 'string' }, newMessages: { type: 'integer', minimum: 0 },
        pruned: { type: 'integer', minimum: 0 }, status: { type: 'string' }, reason: { type: 'string' },
      },
    },
  },
  'messages:bridge:status': {
    direction: 'server-to-client',
    summary: 'A chat bridge account changed connection state (pairing, connecting, connected, error, disconnected, unpaired). No session material.',
    payloadSchema: {
      type: 'object', required: ['accountId', 'status'], additionalProperties: false,
      properties: {
        accountId: { type: 'string' },
        status: { type: 'string', enum: ['pairing', 'connecting', 'connected', 'error', 'disconnected', 'unpaired'] },
        error: { type: 'string' },
      },
    },
  },
  'cos:reviewer-verdict:recorded': {
    direction: 'server-to-client',
    summary: 'A CLI reviewer verdict was recorded on its running agent; the Learning tab re-reads its verdict stats. CoS subscribers only.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'reviewer', 'verdict'], additionalProperties: false,
      properties: {
        agentId: { type: 'string' },
        reviewer: { type: 'string' },
        verdict: { type: 'string', enum: ['clean', 'findings'] },
      },
    },
  },
  'cos:agent:feedback': {
    direction: 'server-to-client',
    summary: 'Persisted agent feedback after the pending-feedback index has been updated; CoS subscribers only.',
    payloadSchema: {
      type: 'object', required: ['agentId', 'feedback'],
      properties: {
        agentId: { type: 'string' },
        feedback: {
          type: 'object', required: ['rating', 'comment', 'submittedAt'],
          properties: {
            rating: { type: 'string', enum: ['positive', 'negative', 'neutral'] },
            comment: { type: ['string', 'null'] },
            submittedAt: { type: 'string' },
          },
        },
      },
    },
  },
  'peer-execution:changed': Object.freeze({ direction: 'server-to-client', summary: 'Invalidate authenticated peer execution setup and status; no credentials or operation data.', payloadSchema: { type: 'null' } }),
  'genome:clinvar-progress': {
    direction: 'server-to-client', summary: 'ClinVar download and indexing progress for an optional client request ID.',
    payloadSchema: { type: 'object', required: ['message'], properties: { message: { type: 'string' }, requestId: { type: 'string', format: 'uuid' } } },
  },
  'music-video:render-cleanup': {
    direction: 'server-to-client', summary: 'Derived render cleanup changed; refresh the project render inventory.',
    payloadSchema: { type: 'object', required: ['projectId'], properties: { projectId: { type: 'string' } }, additionalProperties: false },
  },
  'music-video:render-spend': {
    direction: 'server-to-client', summary: "A paid render reached the project's spend ledger, or a spend adjustment changed; apply the project's new render spend summary.",
    payloadSchema: { type: 'object', required: ['projectId', 'renderSpend'], properties: { projectId: { type: 'string' }, renderSpend: { type: 'object' } }, additionalProperties: false },
  },
  'music-video:blender': {
    direction: 'server-to-client',
    summary: 'A Blender film job (sync, shot render, cut) was queued, advanced or ended (`kind: job`, at most four a second per job), or the film changed outside a job (`kind: state`); re-read the film state on `state` and on a job that ended.',
    payloadSchema: { type: 'object', required: ['projectId', 'kind'], additionalProperties: false, properties: {
      projectId: { type: 'string' }, kind: { type: 'string', enum: ['job', 'state'] },
      job: { type: 'object', required: ['id', 'kind', 'status'], properties: {
        id: { type: 'string' }, kind: { type: 'string', enum: ['sync', 'render', 'cut'] },
        status: { type: 'string', enum: ['queued', 'running', 'encoding', 'done', 'error', 'canceled'] },
        shotId: { type: 'string' }, quality: { type: 'string', enum: ['still', 'preview', 'final'] },
        frame: { type: 'integer' }, index: { type: 'integer' }, total: { type: 'integer' }, secPerFrame: { type: 'number' },
        queuedAt: { type: 'string' }, startedAt: { type: 'string' }, finishedAt: { type: 'string' },
        error: { type: 'string' }, code: { type: 'string' }, problems: { type: 'array', items: { type: 'string' } }, logFile: { type: 'string' },
      } },
    } },
  },
  'music-video:research-seed': {
    direction: 'server-to-client', summary: 'Research and seed for a shot (sceneId) or cameo (cameoId) started, imported photos (with the saved project), was canceled, or failed.',
    payloadSchema: { type: 'object', required: ['projectId', 'status'], properties: {
      projectId: { type: 'string' }, runId: { type: 'string' }, sceneId: { type: 'string' }, cameoId: { type: 'string' }, status: { type: 'string', enum: ['running', 'done', 'failed', 'canceled'] },
      subject: { type: 'string' }, added: { type: 'integer' }, error: { type: 'string' }, project: { type: 'object' },
    }, additionalProperties: false },
  },
  'music-video:song-revision': {
    direction: 'server-to-client', summary: 'A song revision changed; apply the persisted project snapshot.',
    payloadSchema: { type: 'object', required: ['projectId', 'project'], properties: { projectId: { type: 'string' }, project: { type: 'object' } } },
  },
  'music-video:making-of-draft': {
    direction: 'server-to-client',
    summary: 'A Making-Of X thread draft tab was queued, filling, filled (open), closed by hand, discarded, or cleared after posting.',
    payloadSchema: {
      type: 'object',
      required: ['projectId', 'postId', 'state'],
      additionalProperties: false,
      properties: {
        projectId: { type: 'string' },
        postId: { type: 'string' },
        draftId: { type: 'string' },
        state: { type: 'string', enum: ['queued', 'filling', 'open', 'closed', 'discarded', 'posted'] },
        message: { type: 'string' },
      },
    },
  },
  'catalog:idea-review-changed': {
    direction: 'server-to-client', summary: 'A Creative Catalog idea assessment was queued or finished; refetch the authenticated review.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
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
  'fleet-host:subscribe': {
    direction: 'client-to-server', summary: 'Observe local fleet host readiness while this operator socket is subscribed.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:unsubscribe': {
    direction: 'client-to-server', summary: 'Release this operator socket; stop external probes after the last subscriber leaves.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:changed': {
    room: 'fleet-host',
    direction: 'server-to-client', summary: 'Local host readiness or setup changed; no credentials or records.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'fleet-host:usage:changed': {
    room: 'fleet-host',
    direction: 'server-to-client', summary: 'Local queue or usage ledger changed; read the authenticated usage report.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'tailcat:serve:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate machine-local Tailcat serve status after persistence or process lifecycle changes; no address or diagnostics.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'reference-sheet:changed': {
    direction: 'server-to-client',
    summary: 'Correlated sheet publication outcome after the image copy and character pointer write finish.',
    payloadSchema: {
      type: 'object', required: ['universeId', 'entryId', 'jobId', 'variant', 'status'],
      properties: {
        universeId: { type: 'string' }, entryId: { type: 'string' },
        jobId: { type: 'string' }, variant: { type: 'string' },
        status: { type: 'string', enum: ['ready', 'failed', 'superseded'] },
      },
      additionalProperties: false,
    },
  },
  'eidoverse:projection': {
    direction: 'server-to-client',
    summary: 'Payload-free invalidation after persisted Eidoverse world changes; clients read projection progress through the authenticated API.',
    payloadSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'eidoverse:controllers': {
    direction: 'server-to-client',
    summary: 'Payload-free invalidation after persisted Eidoverse controller changes.',
    payloadSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
  'jev:status': {
    direction: 'server-to-client',
    summary: 'JEV install or sidecar lifecycle changed; reread status without loading a model.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:stats': {
    direction: 'server-to-client',
    summary: 'JEV decision counters persisted; reread aggregate statistics.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:heads': {
    direction: 'server-to-client',
    summary: 'JEV head artifacts or training state changed; reread head metadata.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:examples': {
    direction: 'server-to-client',
    summary: 'Collected decision examples were written or deleted; reread the per-decision counts. No premise or label.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'jev:policy': {
    direction: 'server-to-client',
    summary: 'Invalidate Jev integration policy after settings persistence or restore invalidation; no settings content.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'guard-candidate:status': {
    direction: 'server-to-client',
    summary: 'The shadow guard candidate was installed, removed, loaded or unloaded; reread its status without loading the model.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'guard-candidate:agreement': {
    direction: 'server-to-client',
    summary: 'A shadow agreement counter was persisted; reread the aggregate counts. No content, source or verdict.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'laya:status': {
    direction: 'server-to-client',
    summary: 'Invalidate Laya runtime status after install progress, completion, failure or scoring transitions; no scoring content.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'usage-backfill:updated': {
    direction: 'server-to-client',
    summary: 'Invalidate historical usage backfill status after progress or a durable terminal transition.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:day:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate UTC-day aggregates when the current activity-calendar day expires.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'tribe:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Tribe people, touchpoints and care queue after a write; personId is present when one person changed.',
    payloadSchema: { type: 'object', properties: { personId: { type: 'string' } }, additionalProperties: false },
  },
  'timeline:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Timeline day views and search after activity events were recorded, deleted or erased.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'goals:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate goals after a local write or peer merge.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'modelScan:updated': {
    direction: 'server-to-client',
    summary: 'A security scan of a Hugging Face model finished; the payload is the stored scan record.',
    payloadSchema: { type: 'object', required: ['key', 'scan'], properties: { key: { type: 'string' }, scan: { type: 'object' } } },
  },
  'backup:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate backup status and snapshots after lifecycle or configuration changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'data:overview:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the Data Manager overview after a background storage measurement completes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:decisions:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the decision summary after an appended or collapsed decision.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:insights:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate actionable insights after leftover-branch findings change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:jobs:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the autonomous jobs list after a job changes or its execution is recorded.',
    payloadSchema: {
      type: 'object',
      required: ['jobId', 'reason'],
      additionalProperties: false,
      properties: {
        jobId: { type: 'string' },
        reason: { enum: ['created', 'updated', 'deleted', 'toggled', 'ran'] },
        origin: { type: 'string' },
      },
    },
  },
  'cos:jobs:incidents-changed': {
    direction: 'server-to-client',
    summary: 'A failure incident for an autonomous job was opened, resolved or acknowledged; refetch the Jobs list.',
    payloadSchema: { type: 'object', required: ['jobId'], additionalProperties: false, properties: { jobId: { type: 'string' } } },
  },
  'cos:automation-optimizer:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the automation optimizer settings and change log after a settings save or a submitted, applied or reverted plan.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:schedule:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate upcoming tasks after schedule persistence.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:scheduler:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate upcoming tasks after scheduler registration, cancellation or execution.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:storage:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate CoS recording maintenance progress and policy.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:agents:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate agent aggregates after deletion or cleanup.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:briefing:changed': {
    direction: 'server-to-client',
    summary: 'A daily briefing was saved for a date; reload the Briefing tab.',
    payloadSchema: {
      type: 'object',
      properties: { date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' } },
      required: ['date'],
      additionalProperties: false,
    },
  },
  'games:changed': {
    direction: 'server-to-client',
    summary: 'A Game record was created, updated (including bindings and compile results) or deleted; Games pages re-read the list and the open game.',
    payloadSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, change: { type: 'string', enum: ['created', 'updated', 'deleted'] } },
      required: ['id', 'change'],
      additionalProperties: false,
    },
  },
  'cos:learning:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate learning aggregates and upcoming estimates after persistence.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },

  'agent-processes:subscribe': {
    direction: 'client-to-server',
    summary: 'Subscribe to shared agent process snapshots while the page is mounted.',
    payloadSchema: { type: 'null' },
  },
  'agent-processes:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release agent process snapshots; the last subscriber stops host scans.',
    payloadSchema: { type: 'null' },
  },
  'agent-processes:changed': {
    direction: 'server-to-client',
    summary: 'Agent process snapshot after process or resource usage changes.',
    payloadSchema: {
      type: 'object', required: ['agents'],
      properties: { agents: { type: 'array', items: { type: 'object' } } },
    },
  },
  'digital-twin:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Digital Twin status/settings after persistence or completed peer sync; contains no personal data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'meatspace:death-clock:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate death-clock projection after local or federated inputs change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'cos:mind:visibility': {
    direction: 'server-to-client',
    summary: 'Coalesced environment visibility invalidation for subscribed CoS views; no private records.',
    payloadSchema: { type: 'object', required: ['invalidated'], properties: { invalidated: { type: 'boolean', enum: [true] } }, additionalProperties: false },
  },
  'cos:mind:signals': {
    direction: 'server-to-client',
    summary: 'Coalesced invalidation of the Persistent Mind wake-signal queues for subscribed CoS views; no records.',
    payloadSchema: { type: 'object', required: ['invalidated'], properties: { invalidated: { type: 'boolean', enum: [true] } }, additionalProperties: false },
  },
  'cos:goals:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate operational goal progress after learning statistics persist.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'meatspace:changed': {
    direction: 'server-to-client',
    summary: 'Overview resource invalidation after persisted local or mirrored health changes.',
    payloadSchema: { type: 'object', required: ['resources'], additionalProperties: false,
      properties: { resources: { type: 'array', items: { type: 'string', enum: ['overview', 'alcohol', 'body', 'healthBody', 'blood', 'epigenetic', 'eyes', 'calendar'] } } } },
  },
  'portos:auto-update:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate updater status after runtime, configuration or external git ref changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'software:auto-maintenance:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate automatic software maintenance status after runtime or configuration changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'system:health:changed': {
    room: 'readiness',
    direction: 'server-to-client',
    summary: 'Invalidate health after a service change or changed shared readiness sample.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'auth:password-risk:changed': {
    direction: 'server-to-client',
    summary: 'Public password posture after a password change. The risk revision stays in the gated API.',
    payloadSchema: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } }, additionalProperties: false },
  },
  'capabilities:changed': {
    room: 'readiness',
    direction: 'server-to-client',
    summary: 'Invalidate capabilities after a persisted change or changed readiness sample.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:changed': {
    direction: 'server-to-client',
    summary: 'Shared browser snapshot or read failure changed; reread the cached status.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:subscribe': {
    direction: 'client-to-server',
    summary: 'Observe external browser state while the Browser view is mounted; never launches or navigates.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'browser:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release browser observation; the last subscriber stops the observer.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'loaded-models:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'voice-readiness:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-readiness:changed': {
    room: 'provider-readiness',
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared observation while a viewer is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'provider-status:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:subscribe': {
    direction: 'client-to-server',
    summary: 'Start shared Codex account observation with operator authority.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release observation; the last viewer stops sampling.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'codex-account:changed': {
    direction: 'server-to-client',
    summary: 'Shared sample changed or failed; reconcile through the existing status endpoint.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'readiness:subscribe': {
    direction: 'client-to-server',
    summary: 'Observe health and capability readiness while a view is mounted.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'readiness:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Release readiness observation; the last subscriber stops the observer.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'catalog:identity-changed': {
    direction: 'server-to-client',
    summary: 'Invalidate matching catalog identity receipt and detail views after a durable local change.',
    payloadSchema: { type: 'object', properties: { operationId: { type: 'string' }, sourceId: { type: 'string' }, survivorId: { type: 'string' } },
      required: ['operationId', 'sourceId', 'survivorId'], additionalProperties: false },
  },
  'catalog:photoreal': {
    direction: 'server-to-client',
    summary: 'An Environments photoreal (Blender) render for a place started or settled; carries the job state.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' }, job: { type: 'object' } }, required: ['ingredientId', 'job'], additionalProperties: false },
  },
  'catalog:previz-jobs': {
    direction: 'server-to-client',
    summary: 'Previz work (greybox drafts, AI previz proposals) started or settled; carries every running and recently finished job.',
    payloadSchema: { type: 'object', properties: { jobs: { type: 'array', items: { type: 'object' } } }, required: ['jobs'], additionalProperties: false },
  },
  'catalog:photoreal-scene': {
    direction: 'server-to-client',
    summary: 'A photoreal scene build started or settled; refresh the matching place status.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'catalog:primitive-changed': {
    direction: 'server-to-client',
    summary: 'Refresh creative primitive ownership, membership and usage views after a durable change.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'catalog:assets-changed': {
    direction: 'server-to-client',
    summary: 'A catalog record’s media or references changed after the owning write committed.',
    payloadSchema: { type: 'object', properties: { ingredientId: { type: 'string' } }, required: ['ingredientId'], additionalProperties: false },
  },
  'github:notifications:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate the GitHub notifications inbox, thread drawer and Automations tab after a sync, triage or action changed stored rows.',
    payloadSchema: { type: 'object', properties: { accountId: { type: 'string' } }, required: ['accountId'], additionalProperties: false },
  },
  'code-animation:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate bounded Code Animation job/project galleries and matching details after a durable change; kind "poster" means only the gallery thumbnail changed.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' }, kind: { type: 'string', enum: ['poster'] } }, required: ['id'], additionalProperties: false },

  },
  'mood-board:analyze': {
    direction: 'server-to-client',
    summary: 'Progress of a mood board analyze run (prompt-from-media over pins, then style compose) so a reopened board page can resume showing it.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'done', 'failed'] },
        phase: { type: ['string', 'null'] },
        total: { type: 'integer' },
        done: { type: 'integer' },
        failures: { type: 'integer' },
        error: { type: ['string', 'null'] },
        startedAt: { type: 'string' },
        finishedAt: { type: ['string', 'null'] },
      },
      required: ['boardId', 'status'],
      additionalProperties: false,
    },
  },
  'mood-board:generate': {
    direction: 'server-to-client',
    summary: 'Mood board prompt-writing and image enqueue progress; render progress uses media jobs.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' }, requestId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'queued', 'failed'] },
        phase: { type: ['string', 'null'] }, total: { type: 'integer' },
        error: { type: ['string', 'null'] }, revision: { type: 'integer' }, epoch: { type: 'string' },
        items: { type: 'array', items: { type: 'object', properties: {
          itemId: { type: ['string', 'null'] }, jobId: { type: ['string', 'null'] },
        }, required: ['itemId', 'jobId'], additionalProperties: false } },
        // The exact prompt-writing request and the blocks PortOS added (#11317).
        sentInput: { type: 'object', properties: {
          sentPrompt: { type: 'string' },
          promptAdditions: { type: 'array', items: { type: 'object', properties: {
            id: { type: 'string' }, label: { type: 'string' }, text: { type: 'string' },
          }, required: ['id', 'label', 'text'], additionalProperties: false } },
        }, required: ['sentPrompt', 'promptAdditions'], additionalProperties: false },
      },
      required: ['boardId', 'requestId', 'status', 'revision', 'epoch', 'items'], additionalProperties: false,
    },
  },
  'storyboard:make': {
    direction: 'server-to-client',
    summary: 'A storyboard panel maker node started, finished, failed, or received a frame; reload the board.',
    payloadSchema: {
      type: 'object',
      properties: {
        storyboardId: { type: 'string' },
        panelId: { type: 'string' },
        nodeId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'queued', 'frame', 'done', 'failed'] },
        error: { type: 'string' },
      },
      required: ['storyboardId', 'panelId', 'nodeId', 'status'],
      additionalProperties: false,
    },
  },
  'storyboard:make-batch': {
    direction: 'server-to-client',
    summary: 'Make empty panels (or Redraw all) progress, completion, and cancellation on a storyboard.',
    payloadSchema: {
      type: 'object',
      properties: {
        storyboardId: { type: 'string' },
        runId: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['running', 'canceling', 'canceled', 'done'] },
        redraw: { type: 'boolean' },
        total: { type: 'number' },
        done: { type: 'number' },
        failed: { type: 'number' },
        startedAt: { type: 'string' },
      },
      required: ['storyboardId', 'runId', 'status', 'total', 'done', 'failed'],
      additionalProperties: false,
    },
  },
  'mood-board:item-render': {
    direction: 'server-to-client',
    summary: 'A mood board text note render was queued, finished (the note is now an image item) or failed; reload the board.',
    payloadSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        itemId: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'done', 'failed'] },
        error: { type: 'string' },
      },
      required: ['boardId', 'itemId', 'status'],
      additionalProperties: false,
    },
  },
  'onboarding:changed': {
    direction: 'server-to-client',
    summary: 'Refresh machine-local recipe choices after an operator decision.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' }, decision: { type: 'string' } }, required: ['id', 'decision'], additionalProperties: false },
  },
  'memory:models:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate memory embedding and classifier availability after settings change.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'brain:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate Brain summary and deliver updated schedule status after a persisted metadata change.',
    payloadSchema: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        id: { type: 'string' },
        scheduleStatus: {
          type: 'object',
          properties: {
            lastDailyDigest: { type: ['string', 'null'], format: 'date-time' },
            lastWeeklyReview: { type: ['string', 'null'], format: 'date-time' },
            lastDailyDigestError: brainScheduleError,
            lastWeeklyReviewError: brainScheduleError,
          },
          required: ['lastDailyDigest', 'lastWeeklyReview', 'lastDailyDigestError', 'lastWeeklyReviewError'],
          additionalProperties: false,
        },
      },
      required: ['type'],
      additionalProperties: false,
    },
  },
  'brain:watches:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one saved-source watch after a configuration or status change.',
    payloadSchema: { type: 'object', properties: { sourceType: { enum: ['link', 'feed'] }, sourceId: { type: 'string' } }, required: ['sourceType', 'sourceId'], additionalProperties: false },
  },
  'brain:links:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one link including clone progress and scan-report completion.',
    payloadSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },

  'creative-director:project:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A Creative Director project changed after persistence; fetch only a referenced project.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'commission:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A creative commission changed after persistence.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'pipeline-audio:attached': Object.freeze({
    direction: 'server-to-client',
    summary: 'A queued music render was attached to a Pipeline issue after persistence.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'pipeline-series:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A pipeline series was created, changed or deleted after persistence; refetch the names list or the referenced series.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'universe:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A universe was created, changed or deleted after persistence; refetch the names list or the referenced universe.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  }),
  'music-video:project:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'A music video project was created, changed or deleted after persistence; refetch the names list or the referenced project. `origin` names the socket whose own write it was, which already applied the reply.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, origin: { type: 'string' } }, additionalProperties: false },
  }),
  'fableloom:export:job': Object.freeze({
    direction: 'server-to-client',
    summary: 'Persisted export job snapshot scoped to its loom and job identifier.',
    payloadSchema: { type: 'object', required: ['loomId', 'jobId', 'status', 'revision', 'progress', 'findings'],
      properties: { loomId: { type: 'string' }, jobId: { type: 'string' }, status: { type: 'string' },
        revision: { type: 'integer' }, progress: { type: 'object' }, findings: { type: 'array', items: { type: 'object' } } } },
  }),
  'fableloom:editorial:run': loomRunSnapshot(false),
  'fableloom:production:run': loomRunSnapshot(true),
  'fableloom:shots:run': loomRunSnapshot(false),
  'app:lane-health': {
    direction: 'server-to-client',
    summary: 'Updated lane health report or tracker failure for a managed app.',
    payloadSchema: { type: 'object', required: ['appId', 'data'], properties: { appId: { type: 'string' }, data: { type: 'object' } } },
  },
  'app:deploy': input(appDeploySchema, 'Deploy a managed app with allowlisted flags.'),
  'app:deploy:cancel': input(appDeployCancelSchema, 'Request cancellation of an active deploy. The acknowledgement reports acceptance or an error code.'),
  'app:deploy:complete': {
    direction: 'server-to-client',
    summary: 'Terminal outcome of a managed app deploy, including explicit cancellation and timeout flags.',
    payloadSchema: zodToOpenApiSchema(appDeployCompleteSchema),
  },
  'app:standardize': input(appStandardizeSchema, 'Standardize one registered app.'),
  'app:update': input(appUpdateSchema, 'Run the update lifecycle for one registered app.'),
  'detect:start': input(detectStartSchema, 'Start streamed application detection.'),
  'eidoverse-travel:subscribe': {
    direction: 'client-to-server',
    summary: 'Watch guest destinations while an operator travel panel is visible.',
    payloadSchema: { type: 'null' },
  },
  'eidoverse-travel:unsubscribe': {
    direction: 'client-to-server',
    summary: 'Stop watching guest destinations; the last subscriber stops external probes.',
    payloadSchema: { type: 'null' },
  },
  'eidoverse-travel:destinations': {
    direction: 'server-to-client',
    summary: 'Changed guest destination snapshot for subscribed operator panels only.',
    payloadSchema: {
      type: 'object', required: ['destinations'], additionalProperties: false,
      properties: {
        destinations: {
          type: 'array',
          items: {
            type: 'object', required: ['peerId', 'label'], additionalProperties: false,
            properties: { peerId: { type: 'string' }, label: { type: 'string' } },
          },
        },
      },
    },
  },
  'error:recover': input(errorRecoverSchema, 'Request a bounded recovery task for a reported error.'),
  'fableloom:fal-video:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Public browser video job snapshot on queue, progress and terminal transitions; completion follows durable gallery and scene attachment.',
    payloadSchema: {
      type: 'object',
      required: ['id', 'source', 'loomId', 'episodeId', 'nodeId', 'status', 'statusMsg', 'progress',
        'createdAt', 'startedAt', 'completedAt', 'error', 'videoHistoryId', 'filename'],
      properties: {
        id: { type: 'string' },
        source: { type: 'string', enum: ['fal-browser'] },
        loomId: { type: 'string' },
        episodeId: { type: 'string' },
        nodeId: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed', 'canceled'] },
        statusMsg: { type: 'string' },
        progress: { type: 'number', minimum: 0, maximum: 1 },
        createdAt: { type: 'string' },
        startedAt: { type: ['string', 'null'] },
        completedAt: { type: ['string', 'null'] },
        error: { type: ['string', 'null'] },
        videoHistoryId: { type: ['string', 'null'] },
        filename: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  }),
  'iterm:attach': input(itermSessionRefSchema, 'Start viewing one live iTerm2 session.'),
  'iterm:detach': input(itermSessionRefSchema, 'Stop viewing one live iTerm2 session.'),
  'iterm:input': input(itermInputSchema, 'Type bytes into one live iTerm2 session.'),
  'localLlm:coding-trials:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Local coding trial progress and scored fixtures for the operator.',
    payloadSchema: {
      type: 'object',
      required: ['id', 'status', 'suiteVersion', 'candidates'],
      properties: {
        id: { type: 'string' },
        status: { type: 'string', enum: ['running', 'cancelling', 'complete', 'cancelled', 'failed'] },
        suiteVersion: { type: 'integer' },
        candidates: { type: 'array', items: { type: 'object' } },
      },
    },
  }),
  'localLlm:sweep:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'Public assessment sweep snapshot after a queue state change, including cancellation and final runtime restoration.',
    payloadSchema: {
      type: 'object',
      required: ['status', 'settled', 'total', 'completed', 'results', 'cancelRequested'],
      properties: {
        status: { type: 'string', enum: ['idle', 'running', 'cancelled', 'failed', 'complete'] },
        mode: { type: ['string', 'null'], enum: ['models', 'tunings', null] },
        scope: { type: ['string', 'null'] },
        target: { type: ['object', 'null'], properties: { backend: { type: 'string' }, modelId: { type: 'string' } } },
        settled: { type: 'boolean' },
        startedAt: { type: ['string', 'null'] },
        finishedAt: { type: ['string', 'null'] },
        total: { type: 'integer' },
        completed: { type: 'integer' },
        current: { type: ['object', 'null'], properties: {
          backend: { type: 'string' }, modelId: { type: 'string' },
          tuningLabel: { type: ['string', 'null'] }, startedAt: { type: 'string' },
        } },
        results: { type: 'array', items: { type: 'object', properties: {
          backend: { type: 'string' }, modelId: { type: 'string' },
          tuningLabel: { type: ['string', 'null'] }, finishedAt: { type: 'string' },
          verdict: { type: ['string', 'null'] }, error: { type: ['string', 'null'] },
          meanTokensPerSecond: { type: ['number', 'null'] }, meanCharsPerSecond: { type: ['number', 'null'] },
          tokensEstimated: { type: ['boolean', 'null'] }, reasoningHidden: { type: ['boolean', 'null'] },
          tuningApplied: { type: ['boolean', 'null'] },
          tuningNotApplied: { type: ['string', 'null'] },
        } } },
        cancelRequested: { type: 'boolean' },
        error: { type: ['string', 'null'] },
        restoreError: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
  }),
  'sprites:changed': {
    direction: 'server-to-client',
    summary: 'A sprite run, reference manifest or candidate was persisted; reread this record.',
    payloadSchema: { type: 'object', properties: { recordId: { type: 'string' } }, required: ['recordId'], additionalProperties: false },
  },
  'sprites:jobs-changed': {
    direction: 'server-to-client',
    summary: 'A sprite media job changed lifecycle state; reconcile this record and render lane.',
    payloadSchema: {
      type: 'object',
      properties: { recordId: { type: 'string' }, kind: { type: 'string' }, tagKey: { type: 'string' } },
      required: ['recordId', 'kind', 'tagKey'], additionalProperties: false,
    },
  },
  'media-prompt-history:changed': {
    direction: 'server-to-client',
    summary: 'A media examination was saved; reconcile history without exposing prompt content.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media:collection-primary:changed': {
    direction: 'server-to-client',
    summary: 'A collection consolidation started or finished; refresh its status.',
    payloadSchema: {
      type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false,
    },
  },
  'media:gpu-reservation:changed': {
    direction: 'server-to-client',
    summary: 'Local GPU reservation changed; reconcile the operator view.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media:holders:changed': {
    direction: 'server-to-client',
    summary: 'Which machines hold a media file changed (holdings, Make primary, queued releases); refetch the holders map.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media-jobs:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate queue snapshots after job lifecycle, archive or hold changes.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media-jobs:subscribe': {
    direction: 'client-to-server', summary: 'Observe transient media queue progress on this socket.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media-jobs:unsubscribe': {
    direction: 'client-to-server', summary: 'Stop observing media queue progress on this socket.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'media-jobs:progress': {
    direction: 'server-to-client',
    summary: 'Latest in-memory progress for one running media job, sent to queue subscribers.',
    payloadSchema: {
      type: 'object', required: ['id', 'startedAt', 'progress', 'statusMsg'], additionalProperties: false,
      properties: {
        id: { type: 'string' }, startedAt: { type: 'string' }, progress: { type: 'number' },
        statusMsg: { type: 'string' }, etaMs: { type: 'number' },
      },
    },
  },
  'logs:subscribe': input(logsSubscribeSchema, 'Subscribe to a bounded process-log tail.'),
  'logs:unsubscribe': input(logsUnsubscribeSchema, 'Release one process-log subscription or all legacy subscriptions.'),
  'processes:changed': Object.freeze({
    direction: 'server-to-client',
    summary: 'PM2 snapshot for registered apps sharing a home; null means the probe failed.',
    payloadSchema: {
      type: 'object', required: ['appIds', 'defaultHome', 'processes'],
      properties: {
        appIds: { type: 'array', items: { type: 'string' } },
        defaultHome: { type: 'boolean' },
        processes: { type: ['array', 'null'], items: { type: 'object', properties: {
          name: { type: 'string' }, status: { type: 'string' }, pid: { type: 'number' },
          pm_id: { type: 'number' }, cpu: { type: 'number' }, memory: { type: 'number' },
          uptime: { type: ['number', 'null'] }, restarts: { type: 'number' }, unstableRestarts: { type: 'number' },
          restartEvidence: {
            type: 'object',
            required: ['kind', 'instanceId', 'generationStartedAt', 'startedAt'],
            properties: {
              kind: { enum: ['errored', 'crashLoop'] }, instanceId: { type: ['string', 'null'] },
              generationStartedAt: { type: ['number', 'null'] }, startedAt: { type: ['number', 'null'] }
            }
          }
        } } }
      }
    }
  }),
  'image-to-3d:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one model after a persisted lifecycle change, including progress and deletion.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'blender-model:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one Blender model after a record change, a source write or a build job change (start, finish, cancel); identity only.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'threejs-model:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one model after a persisted lifecycle change, including progress and deletion.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'html-page-run:changed': {
    direction: 'server-to-client',
    summary: 'Invalidate one HTML Pages bench run after a persisted change, including progress, completion and deletion; identity only, no generated HTML.',
    payloadSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  'provider-quota:updated': {
    direction: 'server-to-client',
    summary: 'Invalidate quota cards after a background scrape settles, including failures; no account or quota data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'usage:fleet-billing-updated': {
    direction: 'server-to-client',
    summary: 'Invalidate subscription quota selection after the fleet billing setting changes; no billing or quota data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'usage:native-history-updated': {
    direction: 'server-to-client',
    summary: 'Invalidate the usage report after a provider app usage history refresh changed it; no usage data.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'shell:attach': input(shellAttachSchema, 'Attach this socket to an existing terminal session.'),
  'shell:cd': input(shellCdSchema, 'Change an existing terminal session directory.'),
  'shell:input': input(shellInputSchema, 'Write bytes to an existing terminal session.'),
  'shell:resize': input(shellResizeSchema, 'Resize an existing terminal session.'),
  'shell:stop': input(shellStopSchema, 'Stop an existing terminal session.'),
  'standardize:start': input(standardizeStartSchema, 'Start streamed PM2 standardization for a repository.'),
});

const SOCKET_DIRECTIONS = new Set(['client-to-server', 'server-to-client']);

export const socketEventContractDirections = (entry) => {
  if (!entry || typeof entry !== 'object') return [];
  if (typeof entry.direction === 'string') return [entry.direction];
  return Object.keys(entry).filter((dir) => SOCKET_DIRECTIONS.has(dir) && entry[dir]?.direction === dir);
};

export const socketEventContract = (event, direction) => {
  const entry = SOCKET_EVENT_CONTRACTS[event];
  if (!entry) return null;
  if (typeof entry.direction === 'string') return entry.direction === direction ? entry : null;
  const directed = SOCKET_DIRECTIONS.has(direction) ? entry[direction] : null;
  return directed?.direction === direction ? directed : null;
};

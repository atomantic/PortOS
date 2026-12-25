/** Media generation, queue, storage, and model Socket.IO contracts. */

import { continuityReportSchema } from '../continuityValidation.js';
import { zodToOpenApiSchema } from '../apiContractSchemas.js';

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

export const MEDIA_SOCKET_CONTRACTS = {
  ...genLifecycleContracts,
  'video:audio-track-limit': {
    direction: 'server-to-client',
    summary: 'Refresh the audio track limit for open video editors.',
    payloadSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  'continuity:report': {
    direction: 'server-to-client',
    summary: 'Continuity findings for a completed clip.',
    payloadSchema: zodToOpenApiSchema(continuityReportSchema),
  },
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
  'media:apple-photos:changed': {
    direction: 'server-to-client',
    summary: 'An Apple Photos album import started, moved on or finished; refresh its status.',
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
  'media:history:changed': {
    direction: 'server-to-client',
    summary: 'Local media history rows of one kind changed (`ids` empty with `op: "reconcile"` means the whole list may have changed); refetch open lists or the matching records.',
    payloadSchema: {
      type: 'object', required: ['kind', 'op', 'ids'],
      properties: { kind: { type: 'string' }, op: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } } },
    },
  },
  'media:annotation:updated': {
    direction: 'server-to-client',
    summary: 'A media annotation changed locally or through a peer merge; `entry` is `{ own, others }` with `own` null once the local author cleared theirs.',
    payloadSchema: {
      type: 'object', required: ['key', 'entry'],
      properties: { key: { type: 'string' }, entry: { type: ['object', 'null'] } },
    },
  },
  'media:annotations:bulk-updated': {
    direction: 'server-to-client',
    summary: 'Multiple media annotations changed in one bulk patch; `entries` maps each updated key to `{ own, others }` (or null when cleared).',
    payloadSchema: {
      type: 'object', required: ['entries'],
      properties: {
        entries: { type: 'object', additionalProperties: { type: ['object', 'null'] } },
      },
    },
  },
  'media:sketch:updated': {
    direction: 'server-to-client',
    summary: 'A media sketch was saved; drop stale annotation badges and refresh the record.',
    payloadSchema: {
      type: 'object', required: ['key', 'sketch'],
      properties: { key: { type: 'string' }, sketch: { type: ['object', 'null'] } },
    },
  },
  'footageArchive:sync': {
    direction: 'server-to-client',
    summary: 'Footage archive sync progress: the whole sync state, resent on each change until it is complete, stopped or failed.',
    payloadSchema: {
      type: 'object', required: ['kind', 'status', 'phase', 'total', 'done', 'saved', 'missing', 'rights'],
      properties: {
        kind: { type: 'string' }, id: { type: 'string' },
        status: { type: 'string', enum: ['running', 'complete', 'stopped', 'failed'] },
        phase: { type: 'string' }, total: { type: 'integer' }, done: { type: 'integer' },
        saved: { type: 'integer' }, missing: { type: 'integer' }, rights: { type: 'integer' }, error: { type: 'string' },
      },
    },
  },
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
};

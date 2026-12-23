/**
 * Domain-specific Socket.IO bridges for errors, apps, notifications, digital
 * twin, brain, review queue,
 * code animations, loops, record invalidations, and FableLoom runs.
 */
import { errorEvents, sanitizeContext, socketErrorFields } from '../../lib/errorHandler.js';
import { sourceWatchEvents } from '../../lib/sourceWatchEvents.js';
import { appsEvents } from './appsEvents.js';
import { BRAIN_ENTITY_TYPES, brainEvents } from '../brain/brainEvents.js';
import { codeAnimationEvents } from '../codeAnimation/events.js';
import { cosEvents } from '../cos/cosEvents.js';
import { digitalTwinEvents } from '../digitalTwin/digitalTwinEvents.js';
import { fableLoomRunEvents } from '../fableLoom/runEvents.js';
import { loopEvents } from './loopEvents.js';
import { notificationEvents } from './notificationEvents.js';
import { reviewEvents } from '../reviewEvents.js';
import { recordEvents } from '../sharing/recordEvents.js';
import { emitToOperators } from '../socketIo.js';

const isClientRefusal = (error) => error.status >= 400 && error.status < 500 && error.severity !== 'critical';

const DIGITAL_TWIN_INVALIDATION_EVENTS = [
  'meta:changed',
  'sync:completed',
  'traits:updated',
  'taste:profile-updated',
  'interview:analyzed',
  'feedback:submitted',
  'feedback:weights-recalculated',
];

const REVIEW_COS_INVALIDATION_EVENTS = [
  'tasks:changed',
  'agent:completed',
  'agent:feedback',
  'memory:approved',
  'memory:rejected',
  'memory:deleted',
  'memory:approval-needed',
];

const LOOP_EVENTS = [
  'created',
  'stopped',
  'resumed',
  'deleted',
  'updated',
  'iteration:start',
  'iteration:complete',
  'iteration:error',
  'output',
];

export const RECORD_KIND_CHANNELS = {
  creativeDirectorProject: 'creative-director:project:changed',
  creativeCommission: 'commission:changed',
  storyboard: 'storyboard:changed',
  series: 'pipeline-series:changed',
  universe: 'universe:changed',
  musicVideoProject: 'music-video:project:changed',
  deck: 'deck:changed',
  mediaCollection: 'media-collection:changed',
  moodBoard: 'mood-board:changed',
  track: 'track:changed',
  album: 'album:changed',
  artist: 'artist:changed',
  author: 'author:changed',
  fableLoom: 'fableloom:changed',
  storySession: 'story-builder:changed',
  // Mapped onto the work-changed payload below, so every Film and Writers Room listener follows a synced work.
  writersRoomWork: 'writers-room:work-changed',
};

const FABLELOOM_RUN_CHANNELS = [
  ['export', 'fableloom:export:job'],
  ['editorial', 'fableloom:editorial:run'],
  ['shots', 'fableloom:shots:run'],
  ['production', 'fableloom:production:run'],
];

function setupErrorBridge(subscribers) {
  // Forward error events to error subscribers. Use `safeContext` (second arg
  // from emitErrorEvent) — `error.context` may contain sensitive fields like
  // apiKey/token that must not be broadcast to clients. When the caller emits
  // directly (bypassing `emitErrorEvent`), `safeContext` is undefined; in that
  // case sanitize the raw context defensively rather than passing it through.
  errorEvents.on('error', (error, safeContext) => {
    // A 4xx refusal is answered to its own caller: the browser's request()
    // already toasts its failures, and most refusals come from agents and
    // scripts calling the API, which would otherwise red-toast every open tab.
    if (isClientRefusal(error)) return;
    const context = safeContext !== undefined ? safeContext : sanitizeContext(error.context);
    subscribers.broadcast('errors', 'error:notified', {
      ...socketErrorFields(error, context),
      severity: error.severity,
      timestamp: error.timestamp,
      canAutoFix: error.canAutoFix,
    });
  });
}

function setupBrainBridge() {
  // Record bodies, local paths and provider configuration stay behind HTTP.
  const changed = (type, id) => {
    emitToOperators('brain:changed', { type, id });
    if (type === 'links') emitToOperators('brain:links:changed', { id });
  };
  for (const type of BRAIN_ENTITY_TYPES) {
    brainEvents.on(`${type}:upserted`, ({ id }) => changed(type, id));
    brainEvents.on(`${type}:deleted`, ({ id }) => changed(type, id));
  }
  brainEvents.on('record:changed', ({ type, id }) => changed(type, id));
  brainEvents.on('meta:changed', (meta) => emitToOperators('brain:changed', {
    type: 'meta',
    scheduleStatus: {
      lastDailyDigest: meta.lastDailyDigest ?? null,
      lastWeeklyReview: meta.lastWeeklyReview ?? null,
      lastDailyDigestError: meta.lastDailyDigestError ?? null,
      lastWeeklyReviewError: meta.lastWeeklyReviewError ?? null,
    },
  }));
  sourceWatchEvents.on('changed', ({ sourceType, sourceId, alertsChanged }) => {
    emitToOperators('brain:watches:changed', { sourceType, sourceId });
    if (alertsChanged) reviewEvents.emit('queue:changed');
  });
  // Classification outcome only; the capture's title stays behind the inbox read.
  brainEvents.on('classified', ({ title: _title, ...outcome }) => emitToOperators('brain:classified', outcome));
  brainEvents.on('threads:upserted', ({ id }) => emitToOperators('brain:threads:changed', { id }));
  brainEvents.on('threads:deleted', ({ id }) => emitToOperators('brain:threads:changed', { id }));
}

function setupReviewBridge() {
  // Global invalidations reach the bell/dashboard even without a CoS room
  // subscription. They carry no record payload and are never peer-forwarded.
  for (const event of REVIEW_COS_INVALIDATION_EVENTS) {
    cosEvents.on(event, () => emitToOperators('review:queue:changed'));
  }
  reviewEvents.on('queue:changed', () => emitToOperators('review:queue:changed'));
  // Item bodies stay behind the Review Hub read; the id is the invalidation.
  for (const event of ['item:created', 'item:updated', 'item:deleted']) {
    reviewEvents.on(event, (data) => emitToOperators(`review:${event}`, { id: data?.id }));
  }
  // Bulk status changes ("Mark all read" / "Complete all") carry only ids, a
  // status and a timestamp — nothing to redact.
  reviewEvents.on('items:bulk-updated', (data) => emitToOperators('review:items:bulk-updated', data));
}

function setupRecordBridge() {
  // Bounded invalidations only: records remain behind their existing HTTP gates.
  const forward = ({ recordKind, recordId, origin, deleted }) => {
    const channel = RECORD_KIND_CHANNELS[recordKind];
    if (!channel) return;
    if (recordKind === 'writersRoomWork') {
      emitToOperators(channel, { workId: recordId, draftId: null, part: deleted ? 'deleted' : 'all' });
      return;
    }
    // `origin`: the socket whose own write this was; that tab already applied the reply.
    const withOrigin = recordKind === 'musicVideoProject' && origin;
    emitToOperators(channel, { id: recordId, ...(withOrigin ? { origin } : {}) });
  };
  for (const event of ['updated', 'deleted', 'invalidated']) {
    recordEvents.on(event, forward);
  }
}

export function setupDomainBridges(subscribers, { invalidateMindVisibility }) {
  setupErrorBridge(subscribers);

  appsEvents.on('changed', (data) => {
    invalidateMindVisibility();
    emitToOperators('apps:changed', data);
  });

  for (const event of ['added', 'removed', 'updated']) {
    notificationEvents.on(event, (data) => subscribers.broadcast('notifications', `notifications:${event}`, data));
  }
  notificationEvents.on('count-changed', (count) => subscribers.broadcast('notifications', 'notifications:count', count));
  notificationEvents.on('cleared', () => subscribers.broadcast('notifications', 'notifications:cleared', {}));

  // Forward only invalidations, never private traits, interview text or settings.
  for (const event of DIGITAL_TWIN_INVALIDATION_EVENTS) {
    digitalTwinEvents.on(event, () => emitToOperators('digital-twin:changed', {}));
  }

  setupBrainBridge();

  setupReviewBridge();

  // Stay on the subscriber set so frames never cross the peer relay.
  codeAnimationEvents.on('changed', (payload) => subscribers.broadcast('code-animation', 'code-animation:changed', payload));
  codeAnimationEvents.on('film', (payload) => subscribers.broadcast('code-animation', 'code-animation:film', payload));

  for (const event of LOOP_EVENTS) {
    loopEvents.on(event, (data) => subscribers.broadcast('loops', `loop:${event}`, data));
  }

  setupRecordBridge();

  for (const [event, channel] of FABLELOOM_RUN_CHANNELS) {
    fableLoomRunEvents.on(event, (run) => subscribers.broadcast('fableloom', channel, run));
  }
}

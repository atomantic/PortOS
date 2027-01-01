/**
 * Socket.IO host-control policy and domain error-channel routing.
 *
 * The HTTP twin of `isHostControlSocketEvent` is `isHostControlRoute` in
 * `lib/hostControlRoutes.js`. On a password-free install, remote LAN/tailnet
 * sockets are refused any host-control event with `HOST_CONTROL_FORBIDDEN`;
 * authenticated operator sessions (and local connections when auth is off) are
 * allowed through.
 *
 * `resolveSocketErrorChannel` is the single owner of Socket.IO error-channel
 * routing, shared by host-control refusals (`services/socket.js`) and payload
 * validation failures (`lib/socketValidation.js`) so the waiting UI always
 * settles on the channel its client hook listens on.
 */

export const MAX_LOG_PROCESS_NAME_LENGTH = 200;

export function logProcessNameForError(processName) {
  return typeof processName === 'string' && processName.length <= MAX_LOG_PROCESS_NAME_LENGTH ? processName : '';
}

// Voice turn and image IDs are echoed in responses. Accept only bounded tokens.
export const isVoiceRequestId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

const optionalString = (value) => (typeof value === 'string' ? value : undefined);

// Events that execute on the host — an interactive PTY, keystrokes into the
// user's live iTerm2 sessions, git/npm/PM2/deploy runs in a managed app's
// directory, or host-local probes and subscriptions. Every `shell:*` and
// `iterm:*` event is included by prefix, as is every `generated-preview:*`
// event except `close` (open launches a headless browser/ffmpeg; command can
// record into the gallery) and every `browser-live:*` event except `close`
// (frames show signed-in tabs, and input acts in them). Command, log, process, codex-account,
// readiness, voice-readiness, fleet-host, browser and Eidoverse travel subscriptions
// stream host output or arm host CDP/PM2 probes and peer fan-out, and the
// operator CoS, loop, notification, instance and error subscriptions stream
// private activity. `error:recover` queues a recovery agent that runs shell commands
// (#8716). Detection can bootstrap a PM2 daemon while inspecting an
// app-specific home. Voice turns, image attachments, host slots, realtime
// calls, dictation, and proactive output require operator authority.
export const HOST_CONTROL_SOCKET_EVENTS = new Set([
  'app:update',
  'app:standardize',
  'app:deploy',
  'app:deploy:cancel',
  'standardize:start',
  'detect:start',
  'error:recover',
  'logs:subscribe',
  'agent-processes:subscribe',
  'processes:subscribe',
  'command:subscribe',
  'cos:subscribe',
  'codex-account:subscribe',
  'readiness:subscribe',
  'voice-readiness:subscribe',
  'fleet-host:subscribe',
  'browser:subscribe',
  'eidoverse-travel:subscribe',
  'loops:subscribe',
  'notifications:subscribe',
  'instances:subscribe',
  'errors:subscribe',
  'voice:call:attach',
  'voice:call:audio',
  'voice:call:hangup',
  'voice:capture:start',
  'voice:dictation:set',
  'voice:turn',
  'voice:text',
  'voice:image:attach',
  'voice:output:available',
  'voice:output:claim',
  'voice:realtime:start',
  'voice:realtime:audio',
  'voice:realtime:interrupt',
  'voice:realtime:cut',
]);

export const HOST_CONTROL_SOCKET_PREFIXES = Object.freeze([
  'shell:',
  'iterm:',
  'generated-preview:',
  'browser-live:',
]);

// Closing only stops work, so a refused socket can always tear down its own preview or live view.
export const HOST_CONTROL_SOCKET_EXEMPT_EVENTS = new Set([
  'generated-preview:close',
  'browser-live:close',
]);

export const isHostControlSocketEvent = (event) => typeof event === 'string'
  && !HOST_CONTROL_SOCKET_EXEMPT_EVENTS.has(event)
  && (HOST_CONTROL_SOCKET_EVENTS.has(event) || HOST_CONTROL_SOCKET_PREFIXES.some((prefix) => event.startsWith(prefix)));

// Domain error channels the client actually subscribes to. Each entry maps an
// event (exact match or prefix) to `[channel, payloadExtras]`; callers merge
// their own `code`/`error`/`message` (and validation `details`) onto the extras.
const VOICE_STAGE_FOR_EVENT = (event) => (
  event.startsWith('voice:call:') ? 'call'
    : event.startsWith('voice:capture:') ? 'capture'
      : 'voice'
);

/**
 * Resolve `[errorChannel, domainExtras]` for an inbound Socket.IO `event` and
 * its raw `payload`. Falls back to `[`${event}:error`, {}]`.
 */
export function resolveSocketErrorChannel(event, payload) {
  const name = typeof event === 'string' ? event : '';
  if (name.startsWith('shell:')) return ['shell:error', { sessionId: optionalString(payload?.sessionId) }];
  if (name.startsWith('iterm:')) return ['iterm:error', { id: optionalString(payload?.id) }];
  if (name.startsWith('generated-preview:')) {
    return ['generated-preview:error', {
      requestId: optionalString(payload?.requestId),
      sessionId: optionalString(payload?.sessionId),
    }];
  }
  if (name.startsWith('browser-live:')) return ['browser-live:error', { viewId: optionalString(payload?.viewId) }];
  if (name.startsWith('voice:realtime:')) return ['voice:realtime:state', { active: false }];
  if (name === 'voice:turn' || name === 'voice:text') {
    const stage = name === 'voice:turn' ? 'turn' : 'text';
    return ['voice:error', isVoiceRequestId(payload?.turnId) ? { stage, turnId: payload.turnId } : { stage }];
  }
  if (name === 'voice:image:attach' && isVoiceRequestId(payload?.id)) {
    return ['voice:image', { id: payload.id, status: 'error' }];
  }
  if (name.startsWith('voice:')) return ['voice:error', { stage: VOICE_STAGE_FOR_EVENT(name) }];
  if (name === 'standardize:start') return ['standardize:complete', { success: false }];
  if (name === 'detect:start') return ['detect:complete', { success: false }];
  if (name.startsWith('logs:')) return ['logs:error', { processName: logProcessNameForError(payload?.processName) }];
  if (name.startsWith('agent-processes:')) return ['agent-processes:error', {}];
  if (name.startsWith('processes:')) return ['processes:error', {}];
  if (name.startsWith('command:')) return ['command:error', {}];
  if (name.startsWith('app:')) return [`${name}:error`, { appId: optionalString(payload?.appId) }];
  return [`${name}:error`, {}];
}

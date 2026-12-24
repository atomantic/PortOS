/**
 * Lazily loaded per-connection socket registrars (see `lazySocketRegistrar.js`).
 *
 * Each `events` list must match what the real registrar binds; `lazySocketRegistrars.test.js` fails
 * when a socket module gains or loses an event without this manifest following. Keep static imports
 * out of this file: its purpose is to keep these modules out of the boot closure.
 */
import { createLazySocketRegistrar } from './lazySocketRegistrar.js';

export const lazyVoiceSockets = createLazySocketRegistrar({
  name: 'voice',
  load: () => import('../../sockets/voice.js'),
  register: 'registerVoiceHandlers',
  events: [
    'voice:turn', 'voice:text', 'voice:interrupt', 'voice:reset', 'voice:dictation:set', 'voice:ui:index',
    'voice:screenshot:result', 'voice:image:attach', 'voice:image:remove', 'voice:vision:state',
    'voice:debug:timing', 'voice:ui:read-response', 'voice:output:available', 'voice:output:claim',
    'voice:call:attach', 'voice:call:audio', 'voice:call:detach', 'voice:call:hangup',
    'voice:capture:start', 'voice:capture:stop', 'voice:realtime:start', 'voice:realtime:audio',
    'voice:realtime:interrupt', 'voice:realtime:cut', 'voice:realtime:stop',
  ],
});

export const lazyAppSockets = createLazySocketRegistrar({
  name: 'apps',
  load: () => import('../../sockets/apps.js'),
  register: 'registerAppHandlers',
  events: ['detect:start', 'standardize:start', 'app:update', 'app:standardize', 'app:operations:list', 'app:deploy:cancel', 'app:deploy'],
});

export const lazyShellSockets = createLazySocketRegistrar({
  name: 'shell',
  load: () => import('../../sockets/shell.js'),
  register: 'registerShellHandlers',
  events: ['shell:start', 'shell:attach', 'shell:list', 'shell:input', 'shell:cd', 'shell:resize', 'shell:stop', 'shell:release-views'],
});

export const lazyLogSockets = createLazySocketRegistrar({
  name: 'logs',
  load: () => import('../../sockets/logs.js'),
  register: 'registerLogHandlers',
  events: ['logs:subscribe', 'logs:unsubscribe'],
});

export const lazyItermSockets = createLazySocketRegistrar({
  name: 'iterm',
  load: () => import('../../sockets/iterm.js'),
  register: 'registerItermHandlers',
  events: ['iterm:list', 'iterm:unlist', 'iterm:attach', 'iterm:detach', 'iterm:input'],
});

export const lazyProcessSockets = createLazySocketRegistrar({
  name: 'processes',
  load: () => import('../../sockets/processes.js'),
  register: 'registerProcessHandlers',
  events: ['processes:subscribe', 'processes:unsubscribe'],
});

export const lazySocketRegistrars = Object.freeze([lazyVoiceSockets, lazyAppSockets, lazyShellSockets, lazyLogSockets, lazyItermSockets, lazyProcessSockets]);

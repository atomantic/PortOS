import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { OPERATOR_SOCKET_ROOM } from '../../lib/socketAudience.js';
import { lazyAppSockets, lazySocketRegistrars } from './lazySocketRegistrars.js';

// Each lazy manifest must equal what the real registrar binds, or an event would be
// silently dropped for sockets that have not loaded the module yet.
const REAL = {
  voice: () => import('../../sockets/voice.js').then((m) => m.registerVoiceHandlers),
  apps: () => import('../../sockets/apps.js').then((m) => m.registerAppHandlers),
  shell: () => import('../../sockets/shell.js').then((m) => m.registerShellHandlers),
  logs: () => import('../../sockets/logs.js').then((m) => m.registerLogHandlers),
  iterm: () => import('../../sockets/iterm.js').then((m) => m.registerItermHandlers),
  processes: () => import('../../sockets/processes.js').then((m) => m.registerProcessHandlers),
};

// Operator membership unlocks conditional bindings, so the probe must have it.
const probeSocket = ({ operator }) => Object.assign(new EventEmitter(), {
  id: 'probe', connected: true, data: {}, handshake: { headers: {} },
  rooms: new Set(operator ? [OPERATOR_SOCKET_ROOM] : []),
});

describe('lazy socket registrar manifests', () => {
  it('covers every lazy registrar', () => {
    expect(lazySocketRegistrars.map((entry) => entry.name).sort()).toEqual(Object.keys(REAL).sort());
  });

  it.each(Object.keys(REAL))('%s manifest matches the events its real registrar binds', async (name) => {
    const register = await REAL[name]();
    const socket = probeSocket({ operator: true });
    const bound = new Set();
    for (const method of ['on', 'once', 'addListener']) {
      const original = socket[method].bind(socket);
      socket[method] = (event, listener) => { bound.add(event); return original(event, listener); };
    }
    register(socket, {});
    bound.delete('disconnect');
    const manifest = lazySocketRegistrars.find((entry) => entry.name === name).events;
    expect([...manifest].sort()).toEqual([...bound].sort());
  });

  it('answers an operator operations-list request before the apps module is loaded', async () => {
    lazyAppSockets.__reset();
    const operator = probeSocket({ operator: true });
    const other = probeSocket({ operator: false });
    const replies = { operator: [], other: [] };
    operator.on('app:operations:active', (payload) => replies.operator.push(payload));
    other.on('app:operations:active', (payload) => replies.other.push(payload));
    lazyAppSockets.register(operator, {});
    lazyAppSockets.register(other, {});

    other.emit('app:operations:list');
    operator.emit('app:operations:list');
    await lazyAppSockets.preload();

    await expect.poll(() => replies.operator.length).toBeGreaterThan(0);
    expect(replies.other).toEqual([]);
  });
});

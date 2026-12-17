import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLazySocketRegistrar } from './lazySocketRegistrar.js';

const makeSocket = () => Object.assign(new EventEmitter(), { id: 'sock-1', connected: true });

// A module whose handlers log what they receive, in order.
const makeModule = (log) => ({
  registerThing: vi.fn((socket) => {
    socket.on('thing:ask', (value, ack) => { log.push(['ask', value]); ack?.({ echoed: value }); });
    socket.on('thing:note', (value) => { log.push(['note', value]); });
    socket.on('disconnect', () => log.push(['disconnect']));
  }),
});

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('createLazySocketRegistrar', () => {
  afterEach(() => vi.restoreAllMocks());

  it('loads on the first event, replays it with its ack, and keeps arrival order for events queued during the load', async () => {
    const log = [];
    const module = makeModule(log);
    const gate = Promise.withResolvers();
    const load = vi.fn(async () => { await gate.promise; return module; });
    const lazy = createLazySocketRegistrar({ name: 'thing', load, register: 'registerThing', events: ['thing:ask', 'thing:note'] });
    const socket = makeSocket();
    lazy.register(socket, {});
    expect(load).not.toHaveBeenCalled();

    const ack = vi.fn();
    socket.emit('thing:ask', 'first', ack);
    socket.emit('thing:note', 'second');
    socket.emit('thing:ask', 'third', vi.fn());
    expect(module.registerThing).not.toHaveBeenCalled();

    gate.resolve();
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    expect(log).toEqual([['ask', 'first'], ['note', 'second'], ['ask', 'third']]);
    expect(ack).toHaveBeenCalledWith({ echoed: 'first' });
    expect(socket.listenerCount('thing:ask')).toBe(1);

    socket.emit('thing:note', 'later');
    expect(log.at(-1)).toEqual(['note', 'later']);
    socket.emit('disconnect');
    expect(log.at(-1)).toEqual(['disconnect']);
  });

  it('registers eagerly for later connections once the module is loaded', async () => {
    const log = [];
    const module = makeModule(log);
    const lazy = createLazySocketRegistrar({ name: 'thing', load: async () => module, register: 'registerThing', events: ['thing:ask', 'thing:note'] });
    expect(lazy.loadedModule()).toBeNull();
    const first = makeSocket();
    lazy.register(first, {});
    first.emit('thing:note', 'x');
    await flush();
    expect(lazy.loadedModule()).toBe(module);

    const second = makeSocket();
    lazy.register(second, {});
    expect(module.registerThing).toHaveBeenCalledTimes(2);
    second.emit('thing:note', 'y');
    expect(log.at(-1)).toEqual(['note', 'y']);
  });

  it('never imports the module for a socket that disconnects before using it', async () => {
    const load = vi.fn(async () => makeModule([]));
    const lazy = createLazySocketRegistrar({ name: 'thing', load, register: 'registerThing', events: ['thing:ask'] });
    const socket = makeSocket();
    lazy.register(socket, {});
    socket.emit('disconnect');
    socket.removeAllListeners();
    await flush();
    expect(load).not.toHaveBeenCalled();
    expect(lazy.loadedModule()).toBeNull();
  });

  it('drops the queue when the socket closes during the load', async () => {
    const module = makeModule([]);
    const gate = Promise.withResolvers();
    const lazy = createLazySocketRegistrar({ name: 'thing', load: async () => { await gate.promise; return module; }, register: 'registerThing', events: ['thing:ask'] });
    const socket = makeSocket();
    lazy.register(socket, {});
    socket.emit('thing:ask', 'v');
    socket.connected = false;
    gate.resolve();
    await flush();
    expect(module.registerThing).not.toHaveBeenCalled();
  });

  it('logs a load failure on stderr with a static lead-in and retries on the next event', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const log = [];
    const load = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(makeModule(log));
    const lazy = createLazySocketRegistrar({ name: 'thing', load, register: 'registerThing', events: ['thing:note'] });
    const socket = makeSocket();
    lazy.register(socket, {});
    socket.emit('thing:note', 'lost');
    await flush();
    expect(error).toHaveBeenCalledWith('❌ Socket handlers could not load [thing]: boom');
    expect(log).toEqual([]);

    socket.emit('thing:note', 'retry');
    await flush();
    expect(log).toEqual([['note', 'retry']]);
  });

  it('isolates a throwing replayed handler so later queued events still run', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const seen = [];
    const module = { registerThing: (socket) => {
      socket.on('thing:ask', () => { throw new Error('bad handler'); });
      socket.on('thing:note', (value) => seen.push(value));
    } };
    const lazy = createLazySocketRegistrar({ name: 'thing', load: async () => module, register: 'registerThing', events: ['thing:ask', 'thing:note'] });
    const socket = makeSocket();
    lazy.register(socket, {});
    socket.emit('thing:ask');
    socket.emit('thing:note', 'ok');
    await flush();
    expect(seen).toEqual(['ok']);
    expect(error).toHaveBeenCalledWith('❌ Socket handler error [thing:ask] (thing): bad handler');
  });
});

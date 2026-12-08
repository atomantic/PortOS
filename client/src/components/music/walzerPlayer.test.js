import { describe, it, expect, vi } from 'vitest';
import { createWalzerSession } from './walzerPlayer';

const validated = { score: { bpm: 120, bars: 1, seconds: 2, tracks: [], events: [] }, sources: {} };

function fakePlayer() {
  const calls = [];
  let pos = 0;
  let pass = 0;
  const analyserNode = { frequencyBinCount: 2, getByteFrequencyData: vi.fn() };
  const player = {
    calls,
    missing: [],
    async load() { calls.push('load'); },
    async play(from = 0) { pos = from; calls.push(['play', from]); },
    async pause() { calls.push('pause'); },
    async resume() { calls.push('resume'); },
    async seek(seconds) { pos = seconds; calls.push(['seek', seconds]); },
    async update() { calls.push('update'); return { bar: 1 }; },
    setIntensity(value) { calls.push(['intensity', value]); },
    setTrackLevel(name, level) { calls.push(['level', name, level]); },
    position() { return pos; },
    loops() { return pass; },
    analyser() { return analyserNode; },
    dispose() { calls.push('dispose'); },
    analyserNode,
    setPass(n) { pass = n; },
  };
  return player;
}

function sessionWith(player) {
  return createWalzerSession({
    AudioContextCtor: class {
      constructor() { this.state = 'running'; this.destination = {}; }
      resume() { return Promise.resolve(); }
      close() { this.state = 'closed'; return Promise.resolve(); }
    },
    PlayerCtor: class {
      constructor() { return player; }
    },
  });
}

describe('createWalzerSession transport', () => {
  it('pauses in place, seeks, and restores intensity and track level after a reload', async () => {
    const player = fakePlayer();
    const session = sessionWith(player);
    await session.play(validated);
    expect(session.isPlaying()).toBe(true);
    player.setPass(3);
    await session.pause();
    expect(session.isPlaying()).toBe(false);
    expect(session.isPaused()).toBe(true);
    expect(player.calls).toContain('pause');
    expect(session.loops()).toBe(3);

    await session.seek(1.5);
    expect(session.position()).toBe(1.5);
    session.setIntensity(0.25);
    session.setTrackLevel('lead', 0.4);
    session.stop();
    expect(session.isPlaying()).toBe(false);
    expect(player.calls).toContain('dispose');

    const next = fakePlayer();
    const reloaded = createWalzerSession({
      AudioContextCtor: class {
        constructor() { this.state = 'running'; this.destination = {}; }
        resume() { return Promise.resolve(); }
        close() { this.state = 'closed'; return Promise.resolve(); }
      },
      PlayerCtor: class { constructor() { return next; } },
    });
    // A fresh session starts at the package default. The stopped session keeps its mix.
    await session.play(validated);
    expect(player.calls).toContainEqual(['play', 1.5]);
    expect(player.calls).toContainEqual(['intensity', 0.25]);
    expect(player.calls).toContainEqual(['level', 'lead', 0.4]);
    expect(session.analyser()).toBe(player.analyserNode);
    expect(reloaded.intensity()).toBe(0.7);
    expect(next.calls).not.toContainEqual(['intensity', 0.25]);
  });

  it('reports no analyser when the player does not expose one', async () => {
    const player = fakePlayer();
    delete player.analyser;
    const session = sessionWith(player);
    await session.play(validated);
    expect(session.analyser()).toBeNull();
  });

  it('refuses to keep playing when the local sample cache is missing files', async () => {
    const player = fakePlayer();
    player.missing = ['bd'];
    const session = sessionWith(player);
    await expect(session.play(validated)).rejects.toThrow(/local cache/);
    expect(session.isPlaying()).toBe(false);
  });
});

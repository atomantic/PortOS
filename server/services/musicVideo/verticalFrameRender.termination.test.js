import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({ events: [], proc: null }));

vi.mock('sharp', () => ({
  default: () => ({
    png() { return this; },
    ensureAlpha() { return this; },
    raw() { return this; },
    async toFile() {},
    async toBuffer() { return Buffer.from('frame'); },
  }),
}));
vi.mock('node:fs/promises', () => ({ unlink: vi.fn(async () => { harness.events.push('unlink'); }) }));
vi.mock('../../lib/childProcess.js', async (importOriginal) => ({
  ...await importOriginal(),
  spawn: vi.fn(() => harness.proc),
}));

import { unlink } from 'node:fs/promises';
import { renderVerticalFramedVideo } from './verticalFrameRender.js';

function makeProc() {
  const child = new EventEmitter();
  child.stdin = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    write: () => true,
    end() {},
  });
  child.stderr = new EventEmitter();
  child.kill = vi.fn((signal) => {
    harness.events.push(signal);
    if (signal === 'SIGKILL') setTimeout(() => child.emit('close', null, 'SIGKILL'), 0);
    return true;
  });
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

beforeEach(() => {
  harness.events.length = 0;
  harness.proc = makeProc();
  unlink.mockClear();
});

describe('renderVerticalFramedVideo termination', () => {
  it('waits for SIGKILL escalation and process close before unlinking chrome', async () => {
    const controller = new AbortController();
    const render = renderVerticalFramedVideo({
      ffmpeg: 'ffmpeg', masterPath: 'master.mp4', outputPath: 'output.mp4',
      startSec: 0, endSec: 0.1, signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error('cancelled'));
    await expect(render).rejects.toThrow('cancelled');
    expect(harness.events).toEqual(['SIGTERM', 'SIGKILL', 'unlink']);
  });

  it('retains only the bounded stderr tail in an ffmpeg error', async () => {
    const render = renderVerticalFramedVideo({
      ffmpeg: 'ffmpeg', masterPath: 'master.mp4', outputPath: 'output.mp4',
      startSec: 0, endSec: 0.1,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.proc.stderr.emit('data', Buffer.alloc(100 * 1024, 'a'));
    harness.proc.stderr.emit('data', Buffer.from('TAIL_MARKER'));
    harness.proc.emit('close', 1);
    const error = await render.catch((err) => err);
    expect(error.message).toContain('TAIL_MARKER');
    expect(error.message.length).toBeLessThan(65 * 1024);
  });
});

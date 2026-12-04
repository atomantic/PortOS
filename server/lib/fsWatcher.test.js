import { mkdtemp, mkdir, rm, writeFile, rename, unlink, appendFile, realpath, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { watchPaths } from './fsWatcher.js';

let root;
let watchers;

const open = (targets, options) => {
  const w = watchPaths(targets, options);
  watchers.push(w);
  const events = [];
  const raw = [];
  w.on('all', (event, path) => events.push([event, path]));
  w.on('raw', (_type, path) => raw.push(path));
  return { w, events, raw };
};
const settle = (ms = 150) => new Promise(r => setTimeout(r, ms));
const DEADLINE = 4000;
// Diagnostics name fixture-relative paths only, never the temp root.
const label = (path) => relative(root, path);
const until = async (predicate, describe) => {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > DEADLINE) throw new Error(`timed out waiting for watcher event: ${describe()}`);
    await settle(20);
  }
};
// Wait for a classified event (any kind when event is null). A timeout names
// the failing stage: no native notification for the path, or a native
// notification that watchPaths did not turn into the expected event.
const waitEvent = (h, event, path) => until(
  () => h.events.some(([e, p]) => p === path && (event === null || e === event)),
  () => `${event ?? 'any'} ${label(path)} (${h.raw.includes(path)
    ? 'native event delivered; watchPaths did not classify it'
    : 'no native event delivered for this path'})`,
);

// Readiness handshake. A native stream (FSEvents on macOS) goes live
// asynchronously after fs.watch returns, and a write that lands before then is
// never delivered. Rewrite a probe file in dir until the watcher's own native
// handle reports it, so each case's writes start against a live stream and an
// unavailable stream fails here, distinguishable from a product regression.
// With classified, the probe must also round-trip as add and unlink. Returns
// the non-probe events emitted while arming; events and raw are then cleared.
const arm = async (h, dir, { classified = true } = {}) => {
  await h.w.ready;
  const probe = join(dir, '.watch-ready');
  const start = Date.now();
  let writes = 0;
  while (!h.raw.includes(probe)) {
    if (Date.now() - start > DEADLINE) {
      throw new Error(`watcher readiness: native notifications unavailable (no event for ${writes} probe writes in ${label(dir) || '.'})`);
    }
    await writeFile(probe, String(writes++));
    for (let i = 0; i < 10 && !h.raw.includes(probe); i++) await settle(25);
  }
  if (classified) await waitEvent(h, 'add', probe);
  await unlink(probe);
  if (classified) await waitEvent(h, 'unlink', probe);
  const other = h.events.filter(([, p]) => p !== probe);
  h.events.length = 0;
  h.raw.length = 0;
  return other;
};

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'fswatcher-')));
  watchers = [];
});
afterEach(async () => {
  await Promise.all(watchers.map(w => w.close()));
  await rm(root, { recursive: true, force: true });
});

describe('watchPaths directories', () => {
  it('skips pre-existing files with ignoreInitial, then reports add, change and unlink', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    await writeFile(join(dir, 'old.txt'), 'x');
    const h = open([dir]);
    expect(await arm(h, dir)).toEqual([]);

    const file = join(dir, 'new.txt');
    await writeFile(file, 'a');
    await waitEvent(h, 'add', file);
    await appendFile(file, 'b');
    await waitEvent(h, 'change', file);
    await unlink(file);
    await waitEvent(h, 'unlink', file);
    // An old file's unlink is reported because it was seeded as known.
    await unlink(join(dir, 'old.txt'));
    await waitEvent(h, 'unlink', join(dir, 'old.txt'));
    expect(h.events.map(([e]) => e)).toEqual(['add', 'change', 'unlink', 'unlink']);
  });

  it('reports existing files as add when ignoreInitial is false', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    await writeFile(join(dir, 'old.txt'), 'x');
    const { w, events } = open([dir], { ignoreInitial: false });
    await w.ready;
    expect(events).toEqual([['add', join(dir, 'old.txt')]]);
  });

  it('watches nested directories recursively', async () => {
    const dir = join(root, 'dir');
    await mkdir(join(dir, 'sub'), { recursive: true });
    const h = open([dir]);
    await arm(h, dir);
    const file = join(dir, 'sub', 'deep.json');
    await writeFile(file, '{}');
    await waitEvent(h, 'add', file);
  });

  it('filters paths matching the ignored regex', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const h = open([dir], { ignored: /\.lock$/ });
    await arm(h, dir);
    await writeFile(join(dir, 'a.lock'), '1');
    const kept = join(dir, 'a.txt');
    await writeFile(kept, '1');
    await waitEvent(h, null, kept);
    await settle(200);
    expect(h.raw).toContain(join(dir, 'a.lock'));
    expect(h.events.some(([, p]) => p.endsWith('.lock'))).toBe(false);
  });
});

describe('watchPaths awaitWriteFinish', () => {
  const stable = { stabilityThreshold: 200, pollInterval: 40 };

  it('holds the add until writes stop for the stability window', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const h = open([dir], { awaitWriteFinish: stable });
    await arm(h, dir);
    const file = join(dir, 'big.bin');
    const started = Date.now();
    await writeFile(file, '1');
    for (let i = 0; i < 4; i++) { await settle(80); await appendFile(file, 'more'); }
    expect(h.events).toEqual([]);
    await waitEvent(h, 'add', file);
    expect(h.events).toEqual([['add', file]]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(stable.stabilityThreshold);
  });

  it('cancels a pending stability poll when the file is unlinked mid-write', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const h = open([dir], { awaitWriteFinish: stable });
    await arm(h, dir);
    const file = join(dir, 'gone.bin');
    await writeFile(file, '1');
    await settle(60);
    await unlink(file);
    await settle(500);
    expect(h.raw).toContain(file);
    expect(h.events).toEqual([]);
  });
});

describe('watchPaths file targets', () => {
  it('follows atomic rename replacement and a target that does not exist yet', async () => {
    const gitDir = join(root, 'git');
    await mkdir(join(gitDir, 'refs'), { recursive: true });
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    const head = join(gitDir, 'HEAD');
    const packed = join(gitDir, 'packed-refs');
    const h = open([head, join(gitDir, 'refs'), packed], { ignored: /\.lock$/ });
    // Arm both native handles: the parent-dir watch and the recursive refs watch.
    await arm(h, gitDir, { classified: false });
    await arm(h, join(gitDir, 'refs'));

    await writeFile(join(gitDir, 'HEAD.lock'), 'ref: refs/heads/next\n');
    await rename(join(gitDir, 'HEAD.lock'), head);
    await waitEvent(h, 'change', head);
    // A second replacement still fires: the watch is on the parent, not the inode.
    h.events.length = 0;
    await writeFile(join(gitDir, 'HEAD.lock'), 'ref: refs/heads/main\n');
    await rename(join(gitDir, 'HEAD.lock'), head);
    await waitEvent(h, null, head);

    await writeFile(join(gitDir, 'packed-refs.lock'), '# pack\n');
    await rename(join(gitDir, 'packed-refs.lock'), packed);
    await waitEvent(h, 'add', packed);

    const branch = join(gitDir, 'refs', 'heads-main');
    await writeFile(branch, 'abc\n');
    await waitEvent(h, null, branch);
    expect(h.events.some(([, p]) => p.endsWith('.lock'))).toBe(false);
    // Unrelated siblings of a watched file are not reported.
    // Trailing events from the branch write can land late on loaded Linux
    // inotify, so assert on the sibling's path rather than an empty list.
    const index = join(gitDir, 'index');
    await writeFile(index, 'x');
    await settle(250);
    expect(h.events.some(([, p]) => p === index)).toBe(false);
  });

  it('reports a same-size atomic replacement when mtime does not advance', async () => {
    const gitDir = join(root, 'git');
    await mkdir(gitDir);
    const head = join(gitDir, 'HEAD');
    // Both git ref lines are 21 bytes. A coarse clock (or one millisecond)
    // leaves size and mtime unchanged across the rename, which is the
    // replacement the parent-directory watch exists to observe.
    const stamp = new Date('2020-01-01T00:00:00Z');
    const stage = async (body) => {
      const lock = `${head}.lock`;
      await writeFile(lock, body);
      await utimes(lock, stamp, stamp);
      await rename(lock, head);
    };
    await stage('ref: refs/heads/next\n');
    const h = open([head]);
    await arm(h, gitDir, { classified: false });
    await stage('ref: refs/heads/main\n');
    await waitEvent(h, 'change', head);
  });
});

describe('watchPaths error handling and close', () => {
  it('survives a watched directory being removed and stays closable', async () => {
    const dir = join(root, 'dir');
    await mkdir(join(dir, 'refs'), { recursive: true });
    const h = open([dir]);
    h.w.on('error', () => {});
    await arm(h, dir);
    await rm(join(dir, 'refs'), { recursive: true });
    await settle(200);
    await expect(h.w.close()).resolves.toBeUndefined();
  });

  it('stops delivering events and releases pending timers after close', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const h = open([dir], { awaitWriteFinish: { stabilityThreshold: 200, pollInterval: 40 } });
    await arm(h, dir);
    await writeFile(join(dir, 'late.txt'), '1');
    await settle(80);
    await h.w.close();
    expect(h.w.listenerCount('all')).toBe(0);
    await settle(400);
    expect(h.events).toEqual([]);
    await expect(h.w.close()).resolves.toBeUndefined();
  });
});

describe('watchPaths raw native events', () => {
  it('reports native notifications for unwatched siblings of a file target without classifying them', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const target = join(dir, 'HEAD');
    const h = open([target]);
    await arm(h, dir, { classified: false });
    const sibling = join(dir, 'index');
    await writeFile(sibling, 'x');
    await until(() => h.raw.includes(sibling), () => `raw ${label(sibling)}`);
    await writeFile(target, 'ref\n');
    await waitEvent(h, 'add', target);
    expect(h.events).toEqual([['add', target]]);
  });

  it('routes a throwing raw listener to the error event', async () => {
    const dir = join(root, 'dir');
    await mkdir(dir);
    const h = open([dir]);
    await arm(h, dir);
    const errors = [];
    h.w.on('error', err => errors.push(err.message));
    h.w.on('raw', () => { throw new Error('raw listener failed'); });
    const file = join(dir, 'a.txt');
    await writeFile(file, '1');
    await waitEvent(h, 'add', file);
    expect(errors).toContain('raw listener failed');
  });
});

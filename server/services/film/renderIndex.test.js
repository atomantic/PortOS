/**
 * Parallel render/state indexing: byte-for-byte equivalence across concurrency
 * levels, single-pass directory scanning with symlink containment in stills,
 * sheets and cuts, unknown dirent fallback, and bounded worker concurrency.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeBlenderRecord } from '../../lib/musicVideo/musicVideoBlender.js';

const fsSpies = vi.hoisted(() => ({
  lstatCalls: [],
  readdirCalls: [],
  mockReaddir: null,
}));

vi.mock('node:fs/promises', async (load) => {
  const actual = await load();
  return {
    ...actual,
    lstat: (...args) => {
      fsSpies.lstatCalls.push(String(args[0]));
      return actual.lstat(...args);
    },
    readdir: (...args) => {
      fsSpies.readdirCalls.push({ path: String(args[0]), options: args[1] });
      if (fsSpies.mockReaddir) return fsSpies.mockReaddir(...args, actual.readdir);
      return actual.readdir(...args);
    },
  };
});

import { readBlenderRenders } from './renderIndex.js';
import { getBlenderState } from './state.js';
import { readRegularFileNames } from './workspace.js';

const tempRoots = [];

function makeTempRoot(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  fsSpies.lstatCalls.length = 0;
  fsSpies.readdirCalls.length = 0;
  fsSpies.mockReaddir = null;
  while (tempRoots.length) {
    rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
});

function createMultiShotWorkspace(shotCount) {
  const root = makeTempRoot('film-render-index-test-');
  const workspaceDir = join(root, 'workspace');
  const srcDir = join(workspaceDir, 'src');
  const shotsSrcDir = join(srcDir, 'shots');
  const rendersDir = join(workspaceDir, 'renders');
  mkdirSync(shotsSrcDir, { recursive: true });
  mkdirSync(join(rendersDir, 'cuts'), { recursive: true });
  writeFileSync(join(srcDir, 'film.py'), '# film entry\n');

  const shots = [];
  for (let i = 0; i < shotCount; i += 1) {
    const id = `s${String(i + 1).padStart(3, '0')}`;
    const start = i * 4;
    const end = start + 4;
    writeFileSync(join(shotsSrcDir, `${id}.py`), `# shot ${id}\n`);
    shots.push({
      id,
      label: `Shot ${i + 1}`,
      start,
      end,
      deps: [`shots/${id}.py`],
      ...(i % 5 === 0 ? { handles: { in: 0.5, out: 0.5 } } : {}),
    });

    const shotDir = join(rendersDir, id);
    const stillsDir = join(shotDir, 'stills');
    const sheetsDir = join(shotDir, 'sheets');
    mkdirSync(stillsDir, { recursive: true });
    mkdirSync(sheetsDir, { recursive: true });

    const stillsList = [];
    for (let s = 0; s < 3; s += 1) {
      const file = `t${String(100000000 + i * 10 + s)}.png`;
      writeFileSync(join(stillsDir, file), 'png');
      if (s < 2) writeFileSync(join(stillsDir, file.replace(/\.png$/, '.thumb.jpg')), 'jpg');
      stillsList.push({
        file,
        timeSec: start + s * 0.5,
        createdAt: `2026-01-01T00:00:0${s}.000Z`,
        srcHash: 'h',
      });
    }
    writeFileSync(join(stillsDir, 'stills.json'), JSON.stringify(stillsList));

    const sheetsList = [];
    for (let c = 0; c < 2; c += 1) {
      const file = `sheet-${c * 48}-${(c + 1) * 48}-e6.jpg`;
      writeFileSync(join(sheetsDir, file), 'jpg');
      sheetsList.push({
        file,
        firstFrame: c * 48,
        lastFrame: (c + 1) * 48,
        every: 6,
        columns: 4,
        tiles: 8,
        startSec: start,
        endSec: end,
        fromPreview: c === 0,
        createdAt: `2026-01-01T00:01:0${c}.000Z`,
        srcHash: 'h',
      });
    }
    writeFileSync(join(sheetsDir, 'sheets.json'), JSON.stringify(sheetsList));

    for (const quality of ['preview', 'final']) {
      const qDir = join(shotDir, quality);
      const framesDir = join(qDir, 'frames');
      mkdirSync(framesDir, { recursive: true });
      const complete = quality === 'preview' || i % 3 !== 0;
      writeFileSync(join(qDir, 'render.json'), JSON.stringify({
        complete,
        frameCount: 96,
        width: 1280,
        height: 720,
        fps: 24,
        startFrame: start * 24,
        endFrame: end * 24,
        finishedAt: complete ? `2026-01-02T00:00:${String(i % 60).padStart(2, '0')}.000Z` : null,
        durationMs: 1200,
        srcHash: 'h',
        settingsHash: 's',
      }));
      if (complete) {
        writeFileSync(join(qDir, 'shot.mp4'), 'mp4');
        writeFileSync(join(qDir, 'poster.jpg'), 'jpg');
        if (i % 5 === 0) {
          for (let f = 0; f < 4; f += 1) {
            writeFileSync(join(framesDir, `handle_in_${String(start * 24 - 12 + f).padStart(6, '0')}.png`), 'png');
          }
        }
      } else {
        for (let f = 0; f < 5; f += 1) {
          writeFileSync(join(framesDir, `frame_${String(start * 24 + f).padStart(6, '0')}.png`), 'png');
        }
      }
    }

    if (i % 2 === 0) writeFileSync(join(shotDir, 'shot.blend'), 'blend');
  }

  const cutsList = [];
  for (let c = 0; c < 6; c += 1) {
    const quality = c % 2 === 0 ? 'preview' : 'final';
    const file = `${quality}-cut${c}.mp4`;
    writeFileSync(join(rendersDir, 'cuts', file), 'mp4');
    cutsList.push({
      id: `cut-${c}`,
      quality,
      file,
      createdAt: `2026-01-02T00:00:${String(c).padStart(2, '0')}.000Z`,
      durationSec: shotCount * 4,
      missing: [],
      stale: [],
      filmLook: false,
    });
  }
  writeFileSync(join(rendersDir, 'cuts', 'cuts.json'), JSON.stringify(cutsList));

  const manifest = {
    title: 'Multi-shot Fixture',
    syncedAt: '2026-01-01T00:00:00.000Z',
    fps: 24,
    options: [],
    srcHash: 'tree',
    shots,
  };
  writeFileSync(join(workspaceDir, 'manifest.json'), JSON.stringify(manifest));

  const record = normalizeBlenderRecord({ importedCodeInert: true });
  const owner = {
    kind: 'standalone-test',
    id: 'multi-shot',
    workspaceDir,
    timeline: async () => ({ durationSec: shotCount * 4, fps: 24 }),
    song: async () => null,
    readRecord: async () => record,
    writeRecord: async () => record,
    emit: () => {},
  };

  return { owner, manifest, record };
}

describe('parallel Blender render and state indexing', () => {
  it('returns byte-for-byte identical JSON for 60 shots across sequential and parallel concurrency', async () => {
    const { owner, manifest, record } = createMultiShotWorkspace(60);

    const serialRenders = await readBlenderRenders(owner, manifest, {
      settings: record.settings,
      skipCodeClosures: true,
      concurrency: 1,
    });
    const parallelRenders = await readBlenderRenders(owner, manifest, {
      settings: record.settings,
      skipCodeClosures: true,
    });

    expect(JSON.stringify(parallelRenders)).toBe(JSON.stringify(serialRenders));
    expect(Object.keys(parallelRenders)).toEqual(manifest.shots.map((shot) => shot.id));

    const state = await getBlenderState(owner);
    expect(JSON.stringify(state.renders)).toBe(JSON.stringify(serialRenders));
    expect(state.cuts).toHaveLength(6);
    expect(state.workspace.exists).toBe(true);
    expect(state.workspace.hasFilm).toBe(true);
  });

  it('ignores symlinks and missing files in stills, sheets, and cuts with single-pass directory scans and zero per-entry lstats', async () => {
    const root = makeTempRoot('film-single-pass-test-');
    const workspaceDir = join(root, 'workspace');
    const srcDir = join(workspaceDir, 'src');
    const rendersDir = join(workspaceDir, 'renders');
    const shotDir = join(rendersDir, 's010');
    const stillsDir = join(shotDir, 'stills');
    const sheetsDir = join(shotDir, 'sheets');
    const cutsDir = join(rendersDir, 'cuts');
    mkdirSync(join(srcDir, 'shots'), { recursive: true });
    mkdirSync(stillsDir, { recursive: true });
    mkdirSync(sheetsDir, { recursive: true });
    mkdirSync(cutsDir, { recursive: true });

    writeFileSync(join(srcDir, 'film.py'), '# film\n');
    writeFileSync(join(srcDir, 'shots', 's010.py'), '# shot\n');

    // External target for symlinks
    const externalFile = join(root, 'outside.bin');
    writeFileSync(externalFile, 'secret');

    // Stills: 1 regular with regular thumb, 1 regular with symlink thumb, 1 symlink still, 1 missing still
    writeFileSync(join(stillsDir, 't000000001.png'), 'png');
    writeFileSync(join(stillsDir, 't000000001.thumb.jpg'), 'jpg');
    writeFileSync(join(stillsDir, 't000000002.png'), 'png');
    symlinkSync(externalFile, join(stillsDir, 't000000002.thumb.jpg'));
    symlinkSync(externalFile, join(stillsDir, 't000000003.png'));
    writeFileSync(join(stillsDir, 'stills.json'), JSON.stringify([
      { file: 't000000001.png', timeSec: 1, createdAt: '2026-01-01T00:00:01.000Z', srcHash: 'h' },
      { file: 't000000002.png', timeSec: 2, createdAt: '2026-01-01T00:00:02.000Z', srcHash: 'h' },
      { file: 't000000003.png', timeSec: 3, createdAt: '2026-01-01T00:00:03.000Z', srcHash: 'h' },
      { file: 't000000004.png', timeSec: 4, createdAt: '2026-01-01T00:00:04.000Z', srcHash: 'h' },
    ]));

    // Sheets: 1 regular, 1 symlink, 1 missing
    writeFileSync(join(sheetsDir, 'sheet-0-48-e6.jpg'), 'jpg');
    symlinkSync(externalFile, join(sheetsDir, 'sheet-48-96-e6.jpg'));
    writeFileSync(join(sheetsDir, 'sheets.json'), JSON.stringify([
      { file: 'sheet-0-48-e6.jpg', firstFrame: 0, lastFrame: 48, every: 6, columns: 4, tiles: 8, startSec: 0, endSec: 2, createdAt: '2026-01-01T00:00:01.000Z', srcHash: 'h' },
      { file: 'sheet-48-96-e6.jpg', firstFrame: 48, lastFrame: 96, every: 6, columns: 4, tiles: 8, startSec: 2, endSec: 4, createdAt: '2026-01-01T00:00:02.000Z', srcHash: 'h' },
      { file: 'sheet-96-144-e6.jpg', firstFrame: 96, lastFrame: 144, every: 6, columns: 4, tiles: 8, startSec: 4, endSec: 6, createdAt: '2026-01-01T00:00:03.000Z', srcHash: 'h' },
    ]));

    // Cuts: 1 regular, 1 symlink, 1 missing
    writeFileSync(join(cutsDir, 'preview-valid.mp4'), 'mp4');
    symlinkSync(externalFile, join(cutsDir, 'preview-link.mp4'));
    writeFileSync(join(cutsDir, 'cuts.json'), JSON.stringify([
      { id: 'c1', quality: 'preview', file: 'preview-valid.mp4', createdAt: '2026-01-01T00:00:01.000Z', durationSec: 4 },
      { id: 'c2', quality: 'preview', file: 'preview-link.mp4', createdAt: '2026-01-01T00:00:02.000Z', durationSec: 4 },
      { id: 'c3', quality: 'preview', file: 'preview-missing.mp4', createdAt: '2026-01-01T00:00:03.000Z', durationSec: 4 },
    ]));

    const manifest = {
      title: 'Symlink Test',
      syncedAt: '2026-01-01T00:00:00.000Z',
      fps: 24,
      options: [],
      srcHash: 'tree',
      shots: [{ id: 's010', label: 'Shot 1', start: 0, end: 4, deps: ['shots/s010.py'] }],
    };
    writeFileSync(join(workspaceDir, 'manifest.json'), JSON.stringify(manifest));

    const record = normalizeBlenderRecord({ importedCodeInert: true });
    const owner = {
      kind: 'standalone-test',
      id: 'symlink-test',
      workspaceDir,
      timeline: async () => ({ durationSec: 4, fps: 24 }),
      song: async () => null,
      readRecord: async () => record,
      writeRecord: async () => record,
      emit: () => {},
    };

    fsSpies.lstatCalls.length = 0;
    fsSpies.readdirCalls.length = 0;

    const state = await getBlenderState(owner);

    // Symlinked and missing entries must be ignored; symlinked thumbnail omitted
    expect(state.renders.s010.stills.map((s) => s.file)).toEqual([
      's010/stills/t000000002.png',
      's010/stills/t000000001.png',
    ]);
    expect(state.renders.s010.stills[0].thumbnail).toBeUndefined();
    expect(state.renders.s010.stills[1].thumbnail).toBe('s010/stills/t000000001.thumb.jpg');

    expect(state.renders.s010.sheets.map((s) => s.file)).toEqual([
      's010/sheets/sheet-0-48-e6.jpg',
    ]);

    expect(state.cuts.map((c) => c.id)).toEqual(['c1']);

    // At most one directory scan per stills, sheets, and cuts folder
    const stillsScans = fsSpies.readdirCalls.filter((call) => call.path === stillsDir);
    const sheetsScans = fsSpies.readdirCalls.filter((call) => call.path === sheetsDir);
    const cutsScans = fsSpies.readdirCalls.filter((call) => call.path === cutsDir);
    expect(stillsScans).toHaveLength(1);
    expect(sheetsScans).toHaveLength(1);
    expect(cutsScans).toHaveLength(1);
    expect(stillsScans[0].options).toEqual({ withFileTypes: true });
    expect(sheetsScans[0].options).toEqual({ withFileTypes: true });
    expect(cutsScans[0].options).toEqual({ withFileTypes: true });

    // Zero per-entry lstat calls inside stills, sheets, or cuts directories
    const perEntryLstats = fsSpies.lstatCalls.filter((path) => (
      path.startsWith(stillsDir) || path.startsWith(sheetsDir) || path.startsWith(cutsDir)
    ));
    expect(perEntryLstats).toEqual([]);
  });

  it('falls back to lstat in readRegularFileNames only when a dirent reports an unknown type', async () => {
    const dir = makeTempRoot('film-unknown-dirent-test-');
    const regularPath = join(dir, 'real.png');
    const symlinkPath = join(dir, 'link.png');
    writeFileSync(regularPath, 'png');
    symlinkSync(regularPath, symlinkPath);

    const unknownDirent = (name) => ({
      name,
      isFile: () => false,
      isDirectory: () => false,
      isSymbolicLink: () => false,
      isFIFO: () => false,
      isSocket: () => false,
      isBlockDevice: () => false,
      isCharacterDevice: () => false,
    });

    fsSpies.mockReaddir = async (path) => {
      if (path === dir) return [unknownDirent('real.png'), unknownDirent('link.png')];
      return fsPromises.readdir(path);
    };

    fsSpies.lstatCalls.length = 0;
    const files = await readRegularFileNames(dir);
    expect([...files]).toEqual(['real.png']);
    expect(fsSpies.lstatCalls).toEqual([regularPath, symlinkPath]);
  });
});

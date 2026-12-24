/**
 * The ingest's Obsidian note is one the user writes in too (#26255). Driven
 * through `startYoutubeIngest` / `deleteIngest` against a real temp vault; only
 * yt-dlp and the stores around the ingest are stubbed.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const tempRoot = createTempDataRoot('portos-yt-note-');
const testDoubles = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../lib/fileUtils.js');
  return makePathsProxy(actual, { dataRoot: tempRoot });
});
vi.mock('../lib/childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: (...args) => testDoubles.spawn(...args),
}));
vi.mock('../lib/ytdlp.js', async (importOriginal) => ({
  ...(await importOriginal()),
  findYtDlp: vi.fn(async () => '/test/yt-dlp'),
}));
vi.mock('./brain/brainLinks.js', () => ({ createLinkFromUrl: vi.fn(async () => ({ id: 'test-link' })) }));
vi.mock('./brain/brainStorage.js', () => ({ getLinkById: vi.fn(async () => null), getLinkByUrl: vi.fn(async () => null) }));
vi.mock('./brain/brainJournal.js', () => ({ getSettings: vi.fn(async () => ({ obsidianVaultId: null })) }));
vi.mock('./cos/cosTaskStore.js', () => ({ addTask: vi.fn() }));
vi.mock('./humanActivity.js', () => ({ recordEvents: vi.fn(async () => undefined) }));

const { addVault } = await import('./obsidian.js');
const { startYoutubeIngest, attachIngestSseClient, deleteIngest, getIngest, updateSettings } = await import('./youtubeIngest.js');

const VIDEO_ID = 'oCnxnaVg0bY';
const VAULT_DIR = join(tempRoot, 'vault');
const MINE_ABOVE = 'Watch again before Friday.\n\n';
const MINE_BELOW = '\n## My notes\n\n- 12:30 is the good part\n';
let caption;

afterAll(() => rmSync(tempRoot, { recursive: true, force: true }));

beforeEach(async () => {
  rmSync(tempRoot, { recursive: true, force: true });
  mkdirSync(join(VAULT_DIR, '.obsidian'), { recursive: true });
  const vault = await addVault({ name: 'Test Vault', path: VAULT_DIR });
  await updateSettings({ obsidianVaultId: vault.id });
  caption = 'first transcript';
  // A stand-in yt-dlp: writes the caption file beside the `-o` template.
  testDoubles.spawn.mockReset().mockImplementation((_bin, args) => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = vi.fn();
    const out = args[args.indexOf('-o') + 1];
    writeFileSync(join(dirname(out), 'subs.en.vtt'), `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${caption}\n`);
    queueMicrotask(() => {
      proc.stdout.end(JSON.stringify({ id: VIDEO_ID, title: 'Ingested talk', duration: 120 }));
      proc.stderr.end();
      proc.emit('close', 0, null);
    });
    return proc;
  });
});

async function ingest() {
  const { jobId } = await startYoutubeIngest({ url: `https://youtu.be/${VIDEO_ID}` });
  const payload = await new Promise((resolve) => {
    attachIngestSseClient(jobId, Object.assign(new EventEmitter(), {
      writeHead: vi.fn(),
      end: vi.fn(),
      write: (frame) => {
        const data = JSON.parse(frame.replace(/^data: /, '').trim());
        if (['complete', 'error', 'canceled'].includes(data.type)) resolve(data);
      },
    }));
  });
  expect(payload.type).toBe('complete');
  return payload;
}

const notePath = async () => join(VAULT_DIR, (await getIngest(VIDEO_ID)).obsidian.path);
const read = (path) => readFileSync(path, 'utf-8');

describe('the ingest note the user also writes in', () => {
  it('keeps text above and below the transcript on a second ingest, with the note\'s own line ends', async () => {
    await ingest();
    const path = await notePath();
    const crlf = (text) => text.replace(/\n/g, '\r\n');
    writeFileSync(path, crlf(`${MINE_ABOVE}${read(path)}${MINE_BELOW}`));

    caption = 'second transcript';
    const { warnings } = await ingest();

    const note = read(path);
    expect(warnings).toEqual([]);
    expect(note).toContain('second transcript');
    expect(note).not.toContain('first transcript');
    expect(note.startsWith(crlf(MINE_ABOVE))).toBe(true);
    expect(note.endsWith(crlf(MINE_BELOW))).toBe(true);
    expect(note.replace(/\r\n/g, '')).not.toContain('\n');
  });

  it('leaves a note whose transcript the user edited, and says so', async () => {
    await ingest();
    const path = await notePath();
    const edited = read(path).replace('first transcript', 'first transcript, corrected');
    writeFileSync(path, edited);

    caption = 'second transcript';
    const { warnings } = await ingest();
    expect(warnings).toEqual([expect.stringContaining('Obsidian note was kept as it is')]);
    expect(read(path)).toBe(edited);

    await deleteIngest(VIDEO_ID);
    expect(read(path)).toBe(edited);
  });

  it('removes only what PortOS wrote when an ingest with user text is forgotten', async () => {
    await ingest();
    const path = await notePath();
    writeFileSync(path, `${read(path)}${MINE_BELOW}`);

    expect(await deleteIngest(VIDEO_ID)).toBe(true);

    expect(read(path)).toBe(MINE_BELOW);
  });

  it('deletes a forgotten note that holds nothing else', async () => {
    await ingest();
    const path = await notePath();

    await deleteIngest(VIDEO_ID);

    expect(existsSync(path)).toBe(false);
  });

  // The stored transcript moves on while the note does not (auto-sync off here;
  // an offloaded or unwritable note does the same). Untouched is not edited.
  it('still owns an untouched note that missed a write', async () => {
    await ingest();
    const path = await notePath();
    const pointer = (await getIngest(VIDEO_ID)).obsidian;
    await updateSettings({ autoSync: false });
    caption = 'second transcript';
    await ingest();
    await updateSettings({ autoSync: true });
    expect(read(path)).toContain('first transcript');

    // Auto-sync off drops the index pointer (#26261), so the path is rebuilt by date.
    expect(join(VAULT_DIR, pointer.path)).toBe(path);
    caption = 'third transcript';
    const { warnings } = await ingest();
    expect(warnings).toEqual([]);
    expect(read(path)).toContain('third transcript');

    await deleteIngest(VIDEO_ID);
    expect(existsSync(path)).toBe(false);
  });
});

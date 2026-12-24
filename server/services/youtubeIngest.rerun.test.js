/**
 * Ingesting a video PortOS already knows, over the real link store, ingest index
 * and vault adapter in a scratch data folder. Only yt-dlp and the services an
 * ingest reports to are stubbed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../lib/mockPathsDataRoot.js';

const ytDlp = vi.hoisted(() => ({ video: null, captions: null }));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('youtube-rerun-') }));
vi.mock('./instanceIdentity.js', () => mockTestIdentity());
vi.mock('../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (work) => work() }));
vi.mock('../lib/ytdlp.js', () => ({ findYtDlp: async () => '/test/yt-dlp' }));
vi.mock('../lib/ffmpeg.js', async (importOriginal) => ({ ...(await importOriginal()), findFfmpeg: async () => '/test/ffmpeg' }));
vi.mock('../lib/childProcess.js', async (importOriginal) => ({
  ...(await importOriginal()),
  spawn: (_command, args) => {
    const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    if (ytDlp.captions && args.includes('--write-subs')) {
      writeFileSync(`${args[args.indexOf('-o') + 1]}.en.vtt`, `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${ytDlp.captions}\n`);
    }
    queueMicrotask(() => {
      proc.stdout.end(JSON.stringify(ytDlp.video));
      proc.stderr.end();
      proc.emit('close', 0, null);
    });
    return proc;
  },
}));
vi.mock('./ytdlpAudioImport.js', () => ({
  cleanupYtDlpTemp: async () => {},
  downloadAudioToTempMp3: async () => ({ outcome: 'failed', reason: 'stubbed' }),
}));
vi.mock('./videoDownload.js', () => ({ downloadVideoIntoLibrary: vi.fn() }));
vi.mock('./brain/brainJournal.js', () => ({ getSettings: async () => ({ obsidianVaultId: null }) }));
vi.mock('./humanActivity.js', () => ({ recordEvents: async () => {} }));
vi.mock('./cos/cosTaskStore.js', () => ({ addTask: vi.fn() }));

import * as brainStorage from './brain/brainStorage.js';
import { createLinkFromUrl } from './brain/brainLinks.js';
import { addVault } from './obsidian.js';
import { attachIngestSseClient, deleteIngest, getIngest, startYoutubeIngest, updateSettings } from './youtubeIngest.js';

const VIDEO_ID = 'aBcDeFgHiJk';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const TALK = { id: VIDEO_ID, title: 'The Talk', channel: 'Example Channel', duration: 754 };

/** Run one ingest and return its last frame. */
async function ingest(options = {}) {
  const { jobId } = await startYoutubeIngest({ url: VIDEO_URL, ...options });
  return new Promise((resolve) => {
    attachIngestSseClient(jobId, Object.assign(new EventEmitter(), {
      writeHead: () => {},
      end: () => {},
      write: (data) => {
        const payload = JSON.parse(data.replace(/^data: /, '').trim());
        if (['complete', 'error', 'canceled'].includes(payload.type)) resolve(payload);
      },
    }));
  });
}

beforeEach(async () => {
  ytDlp.video = TALK;
  ytDlp.captions = 'Words of the talk.';
  await deleteIngest(VIDEO_ID);
  for (const link of await brainStorage.getLinks()) await brainStorage.deleteLink(link.id);
});

afterAll(cleanupTempDataRoots);

describe('a bookmark that already has the video', () => {
  const onlyLink = async () => {
    const links = await brainStorage.getLinks();
    expect(links).toHaveLength(1);
    return links[0];
  };

  it('keeps the title, description and type the user gave it', async () => {
    const mine = { title: 'Watch for the part about sleep', description: 'Minute 12 is the key idea', linkType: 'article' };
    await createLinkFromUrl(VIDEO_URL, { ...mine, note: 'For the reading group', tags: ['sleep'] });

    await ingest({ tags: ['talks'] });

    expect(await onlyLink()).toMatchObject({ ...mine, note: 'For the reading group', tags: ['sleep', 'youtube', 'talks'] });
  });

  it('keeps its note when a new one comes with the ingest', async () => {
    await createLinkFromUrl(VIDEO_URL, { note: 'For the reading group' });

    await ingest({ note: 'Quote minute 12' });

    expect((await onlyLink()).note).toBe('For the reading group\n\nQuote minute 12');
  });

  it('gets the text of the video when it was saved as a bare URL', async () => {
    await createLinkFromUrl(VIDEO_URL);

    await ingest();

    expect(await onlyLink()).toMatchObject({
      title: 'The Talk', description: 'Example Channel · 12:34', linkType: 'reference', tags: ['youtube'],
    });
  });

  it('gets new video text on a second ingest, except where the user changed it', async () => {
    await ingest();
    ytDlp.video = { ...TALK, title: 'The Talk (remastered)', channel: 'Renamed Channel' };
    await ingest();
    const link = await onlyLink();
    expect(link).toMatchObject({ title: 'The Talk (remastered)', description: 'Renamed Channel · 12:34' });

    await brainStorage.updateLink(link.id, { title: 'My favourite talk' });
    ytDlp.video = { ...TALK, title: 'The Talk (final)', channel: 'Final Channel' };
    await ingest();

    expect(await onlyLink()).toMatchObject({ title: 'My favourite talk', description: 'Final Channel · 12:34' });
  });
});

describe('a transcript and note from an earlier ingest', () => {
  const vaultPath = join(lazyTempDataRoot('youtube-rerun-vault-'), 'vault');
  let mirror;
  let first;
  const noteFile = () => join(vaultPath, first.obsidian.path);

  beforeAll(async () => {
    await mkdir(vaultPath);
    const vault = await addVault({ name: 'Example Vault', path: vaultPath });
    mirror = { obsidianVaultId: vault.id, autoSync: true };
  });

  beforeEach(async () => {
    await updateSettings(mirror);
    await ingest();
    first = await getIngest(VIDEO_ID);
    expect(existsSync(first.transcript.path)).toBe(true);
    expect(existsSync(noteFile())).toBe(true);
  });

  it('stay listed when a later ingest finds no captions, so Forget removes them', async () => {
    ytDlp.captions = null;

    const frame = await ingest();

    expect(frame).toMatchObject({
      type: 'complete',
      ingest: { transcript: first.transcript, obsidian: first.obsidian },
      warnings: ['No captions were available for this video'],
    });
    expect(await deleteIngest(VIDEO_ID)).toBe(true);
    expect(existsSync(first.transcript.path)).toBe(false);
    expect(existsSync(noteFile())).toBe(false);
  });

  it.each([
    ['mirroring is off', { autoSync: false }],
    ['no vault is chosen', { obsidianVaultId: null }],
  ])('keep the note listed when %s, also after a failed ingest', async (_label, settings) => {
    await updateSettings(settings);

    expect(await ingest()).toMatchObject({ type: 'complete', ingest: { obsidian: first.obsidian } });

    expect(await ingest({ ingestAudio: true })).toMatchObject({ type: 'error' });
    expect(await getIngest(VIDEO_ID)).toMatchObject({ obsidian: first.obsidian, incomplete: expect.any(String) });
  });
});

it('records no transcript for a first ingest without captions', async () => {
  ytDlp.captions = null;

  expect(await ingest()).toMatchObject({ type: 'complete', ingest: { transcript: null, obsidian: null } });
});

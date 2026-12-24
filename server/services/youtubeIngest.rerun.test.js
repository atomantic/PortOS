/**
 * Ingesting a video PortOS already knows, over the real link store, ingest index
 * and vault adapter in a scratch data folder. Only yt-dlp and the services an
 * ingest reports to are stubbed.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'fs';
import { PassThrough } from 'node:stream';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockTestIdentity } from '../lib/mockPathsDataRoot.js';

const ytDlp = vi.hoisted(() => ({ video: null, captions: null }));

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('youtube-rerun-') }));
vi.mock('./instanceIdentity.js', () => mockTestIdentity());
vi.mock('../lib/backupSnapshotBoundary.js', () => ({ withBackupAssetPublication: (work) => work() }));
vi.mock('../lib/ytdlp.js', () => ({ findYtDlp: async () => '/test/yt-dlp' }));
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
vi.mock('./ytdlpAudioImport.js', () => ({ cleanupYtDlpTemp: vi.fn(), downloadAudioToTempMp3: vi.fn() }));
vi.mock('./videoDownload.js', () => ({ downloadVideoIntoLibrary: vi.fn() }));
vi.mock('./brain/brainJournal.js', () => ({ getSettings: async () => ({ obsidianVaultId: null }) }));
vi.mock('./humanActivity.js', () => ({ recordEvents: async () => {} }));
vi.mock('./cos/cosTaskStore.js', () => ({ addTask: vi.fn() }));

import * as brainStorage from './brain/brainStorage.js';
import { createLinkFromUrl } from './brain/brainLinks.js';
import { attachIngestSseClient, deleteIngest, startYoutubeIngest } from './youtubeIngest.js';

const VIDEO_ID = 'aBcDeFgHiJk';
const VIDEO_URL = `https://www.youtube.com/watch?v=${VIDEO_ID}`;
const TALK = { id: VIDEO_ID, title: 'The Talk', channel: 'Example Channel', duration: 754 };

async function ingest(options = {}) {
  const { jobId } = await startYoutubeIngest({ url: VIDEO_URL, ...options });
  const frame = await new Promise((resolve) => {
    attachIngestSseClient(jobId, Object.assign(new EventEmitter(), {
      writeHead: () => {},
      end: () => {},
      write: (data) => {
        const payload = JSON.parse(data.replace(/^data: /, '').trim());
        if (['complete', 'error', 'canceled'].includes(payload.type)) resolve(payload);
      },
    }));
  });
  expect(frame).toMatchObject({ type: 'complete' });
  return frame;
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

import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../lib/ffmpeg.js', () => ({
  probeVideoDuration: vi.fn(async () => 200),
  findFfmpeg: vi.fn(async () => '/usr/local/bin/ffmpeg'),
  runFfmpegProcess: vi.fn(async () => ({ ok: true })),
}));
vi.mock('./pipeline/musicLibrary.js', () => ({
  importUploadedTrack: vi.fn(async () => ({ filename: 'music-suno.mp3', sizeBytes: 10 })),
  MUSIC_UPLOAD_MAX_BYTES: 50 * 1024 * 1024,
}));
vi.mock('./tracks/index.js', () => ({
  createTrack: vi.fn(async (input) => ({ id: 'track-new', ...input })),
  listTracks: vi.fn(async () => []),
  getTrack: async (id) => (await listTracks()).find((track) => track.id === id) ?? null,
  buildRenderAppend: (track, input) => {
    const render = { id: 'render-new', ...input };
    return { render, renders: [...(track.renders || []), render] };
  },
  mutateTrackRenders: async (id, change) => {
    const current = (await listTracks()).find((track) => track.id === id);
    if (!current) return null;
    const mutation = change(current);
    if (!mutation) return current;
    return updateTrack(id, mutation.renders ? { ...mutation.patch, renders: mutation.renders } : mutation.patch);
  },
  updateTrack: vi.fn(async (id, patch) => ({ id, ...patch })),
}));
vi.mock('../lib/sseUtils.js', () => ({ broadcastSse: vi.fn(), attachSseClient: vi.fn(() => true), closeJobAfterDelay: vi.fn() }));
vi.mock('./musicVideo/autonomous/autonomousSuno.js', () => ({ generateSunoSong: vi.fn(), readSunoSongPage: vi.fn() }));
vi.mock('./browser/signInTab.js', () => ({ signInTabPath: async () => '/browser/live/TAB1' }));
vi.mock('../lib/safeUrlFetch.js', () => ({ fetchPublicText: vi.fn(), fetchPublicBinary: vi.fn(), resolvePublicUrl: vi.fn() }));

const { ServerError } = await import('../lib/errorHandler.js');
const { broadcastSse } = await import('../lib/sseUtils.js');
const { probeVideoDuration, runFfmpegProcess } = await import('../lib/ffmpeg.js');
const { fetchPublicText, fetchPublicBinary, resolvePublicUrl } = await import('../lib/safeUrlFetch.js');
const { importUploadedTrack } = await import('./pipeline/musicLibrary.js');
const { generateSunoSong, readSunoSongPage } = await import('./musicVideo/autonomous/autonomousSuno.js');
const { createTrack, listTracks, updateTrack } = await import('./tracks/index.js');
const { startSunoImport, cancelSunoImport, readSunoSongStyle } = await import('./trackSunoImport.js');

const ID = '11111111-2222-4333-8444-555555555555';
const songPage = (record) => `<script>self.__next_f.push([1,${JSON.stringify(`5:${JSON.stringify(record)}\n`)}])</script>`;

// A browser export that lands a file through the import's importAudio.
const exportsFile = (page) => async (_fields, deps) => {
  if (page) deps.onSongPage(page);
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const srcDir = await mkdtemp(`${(await import('node:os')).tmpdir()}/suno-test-`);
  await writeFile(`${srcDir}/song.wav`, 'wav');
  await deps.importAudio(`${srcDir}/song.wav`, 'song.wav').finally(() => rm(srcDir, { recursive: true, force: true }));
  return { songId: ID };
};

// The terminal frame the detached job broadcast, once it lands.
const terminal = () => vi.waitFor(() => {
  const frame = broadcastSse.mock.calls.map(([, f]) => f).find((f) => ['complete', 'error', 'canceled'].includes(f.type));
  expect(frame).toBeTruthy();
  return frame;
});

beforeEach(() => {
  vi.clearAllMocks();
  probeVideoDuration.mockResolvedValue(200);
  runFfmpegProcess.mockResolvedValue({ ok: true });
  generateSunoSong.mockRejectedValue(new Error('Sign in to Suno in the PortOS Browser'));
  readSunoSongPage.mockRejectedValue(new Error('Sign in to Suno in the PortOS Browser'));
  fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('ID3audio'), contentType: 'audio/mpeg' });
  listTracks.mockResolvedValue([]);
});

describe('startSunoImport', () => {
  it('imports the audio as a Suno take with the title, lyrics and style from the song page', async () => {
    fetchPublicText.mockResolvedValue(songPage({
      id: ID, title: 'Airplane Mode', audio_url: `https://cdn1.suno.ai/${ID}.mp3`,
      metadata: { prompt: '[Verse]\nno signal', tags: 'dream pop' },
    }));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete', trackId: 'track-new', source: 'suno' });
    expect(fetchPublicBinary).toHaveBeenCalledWith(`https://cdn1.suno.ai/${ID}.mp3`, expect.any(Object));
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.mp3$/), 'Airplane Mode.mp3');
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Airplane Mode', lyrics: '[Verse]\nno signal', prompt: 'dream pop', durationSec: 200,
      renders: [expect.objectContaining({ source: 'suno', sunoSongId: ID, lyrics: '[Verse]\nno signal', prompt: 'dream pop' })],
    }));
  });

  it('takes the excluded styles from the page the browser saw, also when that page gave no WAV', async () => {
    fetchPublicText.mockResolvedValue(songPage({
      id: ID, title: 'Cutting', audio_url: `https://cdn1.suno.ai/${ID}.mp3`, metadata: { prompt: 'words', tags: 'synth-pop' },
    }));
    generateSunoSong.mockImplementation(async (_fields, deps) => {
      deps.onSongPage(songPage({ id: ID, title: 'Cutting', metadata: { prompt: 'words', tags: 'synth-pop', negative_tags: 'metal, cutesy' } }));
      throw new ServerError('Suno: WAV export unlock-required', { status: 502, code: 'SUNO_AUDIO_LOCKED' });
    });
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(readSunoSongPage).not.toHaveBeenCalled();
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'synth-pop, -metal, -cutesy' }));
  });

  it('still imports the audio from Suno\'s CDN when the page cannot be read', async () => {
    fetchPublicText.mockResolvedValue(null);
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(fetchPublicBinary).toHaveBeenCalledWith(`https://cdn1.suno.ai/${ID}.mp3`, expect.any(Object));
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ title: 'Suno song', lyrics: '' }));
  });

  it('follows a share link only on Suno\'s own hosts', async () => {
    resolvePublicUrl.mockResolvedValue(`https://suno.com/song/${ID}`);
    fetchPublicText.mockResolvedValue(null);
    await startSunoImport('https://suno.com/s/AbCdEf123456');
    expect(await terminal()).toMatchObject({ type: 'complete' });
    const { allowUrl } = resolvePublicUrl.mock.calls[0][1];
    expect(allowUrl(new URL('https://suno.com/song/x'))).toBe(true);
    expect(allowUrl(new URL('https://example.com/song/x'))).toBe(false);
    expect(fetchPublicText).toHaveBeenCalledWith(`https://suno.com/song/${ID}`, expect.any(Object));
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({
      renders: [expect.objectContaining({ sunoSongId: ID })],
    }));
  });

  it('reuses a live track that already holds the song and downloads nothing', async () => {
    const existing = {
      id: 'track-kept', title: 'Airplane Mode', deleted: false, audioFilename: 'music-suno.mp3',
      renders: [{ id: 'r-suno', sunoSongId: ID.toUpperCase(), audioFilename: 'music-suno.mp3', source: 'suno' }],
    };
    listTracks.mockResolvedValue([existing]);
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({
      type: 'complete', trackId: 'track-kept', track: existing, source: 'suno', reused: true,
    });
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(fetchPublicText).not.toHaveBeenCalled();
    expect(importUploadedTrack).not.toHaveBeenCalled();
    expect(createTrack).not.toHaveBeenCalled();
    expect(updateTrack).not.toHaveBeenCalled();
  });

  it('selects the matching take when the track is playing a different one', async () => {
    const existing = {
      id: 'track-kept', title: 'Later song', audioFilename: 'other.mp3',
      renders: [
        { id: 'r-suno', sunoSongId: ID, audioFilename: 'music-suno.mp3', source: 'suno' },
        { id: 'r-other', audioFilename: 'other.mp3', source: '' },
      ],
    };
    listTracks.mockResolvedValue([existing]);
    updateTrack.mockImplementation(async (id, patch) => ({ ...existing, id, ...patch }));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({
      type: 'complete', trackId: 'track-kept', reused: true, source: 'suno',
      track: { audioFilename: 'music-suno.mp3' },
    });
    expect(updateTrack).toHaveBeenCalledWith('track-kept', expect.objectContaining({ audioFilename: 'music-suno.mp3' }));
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(createTrack).not.toHaveBeenCalled();
  });

  it('lets a second import of the same song wait and reuse the track the first one creates', async () => {
    let releaseDownload;
    fetchPublicBinary.mockImplementation(() => new Promise((resolve) => {
      releaseDownload = () => resolve({ buffer: Buffer.from('ID3audio'), contentType: 'audio/mpeg' });
    }));
    fetchPublicText.mockResolvedValue(null);
    const created = {
      id: 'track-new', audioFilename: 'music-suno.mp3',
      renders: [{ id: 'r-suno', sunoSongId: ID, audioFilename: 'music-suno.mp3', source: 'suno' }],
    };
    let listed = 0;
    listTracks.mockImplementation(async () => (listed++ === 0 ? [] : [created]));
    createTrack.mockResolvedValue(created);
    const first = startSunoImport(`https://suno.com/song/${ID}`);
    const second = startSunoImport(`https://suno.com/song/${ID}`);
    await vi.waitFor(() => expect(fetchPublicBinary).toHaveBeenCalledTimes(1));
    expect(listTracks).toHaveBeenCalledTimes(1);
    releaseDownload();
    await Promise.all([first, second]);
    const frames = await vi.waitFor(() => {
      const done = broadcastSse.mock.calls.map(([, frame]) => frame).filter((frame) => frame.type === 'complete');
      expect(done).toHaveLength(2);
      return done;
    });
    expect(createTrack).toHaveBeenCalledTimes(1);
    expect(frames.filter((frame) => frame.reused)).toHaveLength(1);
    expect(fetchPublicBinary).toHaveBeenCalledTimes(1);
  });

  it('does not reuse a deleted track or one whose matching render was removed', async () => {
    listTracks.mockResolvedValue([
      { id: 'track-gone', deleted: true, renders: [{ sunoSongId: ID, audioFilename: 'old.mp3' }] },
      { id: 'track-stripped', deleted: false, renders: [{ audioFilename: 'a.mp3', source: 'suno' }] },
    ]);
    fetchPublicText.mockResolvedValue(null);
    await startSunoImport(`https://suno.com/song/${ID}`);
    const frame = await terminal();
    expect(frame).toMatchObject({ type: 'complete', trackId: 'track-new', source: 'suno' });
    expect(frame.reused).toBeUndefined();
    expect(fetchPublicBinary).toHaveBeenCalled();
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({
      renders: [expect.objectContaining({ sunoSongId: ID })],
    }));
  });

  it('reports an error when the audio cannot be downloaded, creating no track', async () => {
    fetchPublicText.mockResolvedValue(null);
    fetchPublicBinary.mockResolvedValue(null);
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'error', error: expect.stringMatching(/was not imported/) });
    expect(createTrack).not.toHaveBeenCalled();
  });

  it.each([
    ['an HTML page', { buffer: Buffer.from('<html>Just a moment…</html>'), contentType: 'text/html; charset=utf-8' }, /was not imported/],
    ['an unplayable file', { buffer: Buffer.from('garbage'), contentType: 'audio/mpeg' }, /not playable audio/],
  ])('refuses %s as the song audio, creating no track', async (_label, body, message) => {
    fetchPublicText.mockResolvedValue(null);
    fetchPublicBinary.mockResolvedValue(body);
    probeVideoDuration.mockResolvedValue(null);
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'error', error: expect.stringMatching(message) });
    expect(importUploadedTrack).not.toHaveBeenCalled();
  });

  it('exports a private song through the signed-in browser, taking its title and lyrics from that page', async () => {
    fetchPublicText.mockResolvedValue(null); // the anonymous page shows nothing for a private song
    fetchPublicBinary.mockResolvedValue(null);
    generateSunoSong.mockImplementation(exportsFile(songPage({ id: ID, title: 'Unreleased', metadata: { prompt: 'draft words', tags: 'lo-fi' } })));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(generateSunoSong).toHaveBeenCalledWith({}, expect.objectContaining({ songIds: [ID], signal: expect.any(AbortSignal), allowUnlock: true }));
    expect(fetchPublicBinary.mock.calls.map(([url]) => url)).not.toContain(`https://cdn1.suno.ai/${ID}.mp4`);
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.wav$/), 'Unreleased.wav');
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ title: 'Unreleased', lyrics: 'draft words', prompt: 'lo-fi' }));
  });

  it('takes the audio out of the public video when Suno withholds the audio file', async () => {
    // Suno's live page names an API placeholder rather than media, and the mp3 403s.
    fetchPublicText.mockResolvedValue(songPage({
      id: ID, title: 'Airplane Mode', audio_url: 'https://studio-api.prod.suno.com/api/forbidden',
      metadata: { prompt: '[Verse]\nno signal', tags: 'dream pop' },
    }));
    fetchPublicBinary.mockImplementation(async (url) => (url.endsWith('.mp4')
      ? { buffer: Buffer.from('mp4bytes'), contentType: 'video/mp4' }
      : null));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(fetchPublicBinary.mock.calls.map(([url]) => url)).toEqual([
      `https://cdn1.suno.ai/${ID}.mp3`, `https://cdn1.suno.ai/${ID}.mp4`,
    ]);
    expect(runFfmpegProcess).toHaveBeenCalledWith({ bin: '/usr/local/bin/ffmpeg', signal: expect.any(AbortSignal), args: expect.arrayContaining(['-vn', '-c:a', 'copy']) });
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.m4a$/), 'Airplane Mode.m4a');
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ title: 'Airplane Mode', lyrics: '[Verse]\nno signal' }));
    expect(generateSunoSong).toHaveBeenCalledWith({}, expect.objectContaining({ allowUnlock: false }));
  });

  it('prefers an original WAV even when public compressed audio is available', async () => {
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Airplane Mode', metadata: { prompt: 'words', tags: 'pop' } }));
    generateSunoSong.mockImplementation(exportsFile(null));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(generateSunoSong).toHaveBeenCalled();
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.wav$/), 'Airplane Mode.wav');
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ title: 'Airplane Mode', lyrics: 'words' }));
  });

  // Uniquely catches a wrong-song export being reported as a sign-in problem.
  it('says the export was a different song, creating no track, when the browser export is refused as one', async () => {
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Airplane Mode', metadata: { prompt: 'words', tags: 'pop' } }));
    generateSunoSong.mockRejectedValue(new ServerError(
      'Suno: the export produced a different song than the one requested, so it was not imported',
      { status: 502, code: 'SUNO_AUDIO_WRONG_SONG' },
    ));
    await startSunoImport(`https://suno.com/song/${ID}`);
    const frame = await terminal();
    expect(frame).toMatchObject({ type: 'error', error: expect.stringMatching(/^Suno: the export produced a different song .* not imported$/) });
    expect(frame.error).not.toMatch(/sign in/i);
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(importUploadedTrack).not.toHaveBeenCalled();
    expect(createTrack).not.toHaveBeenCalled();
  });

  it('keeps progress moving forward through the public extraction fallback', async () => {
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Airplane Mode' }));
    fetchPublicBinary.mockImplementation(async (url) => (url.endsWith('.mp4') ? { buffer: Buffer.from('v'), contentType: 'video/mp4' } : null));
    generateSunoSong.mockRejectedValue(new Error('No browser export'));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    const percents = broadcastSse.mock.calls.map(([, f]) => f).filter((f) => f.type === 'progress').map((f) => f.percent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
  });

  it('transcodes when the video\'s audio track will not copy, and fails when nothing will', async () => {
    fetchPublicText.mockResolvedValue(null);
    fetchPublicBinary.mockImplementation(async (url) => (url.endsWith('.mp4') ? { buffer: Buffer.from('v'), contentType: 'video/mp4' } : null));
    runFfmpegProcess.mockResolvedValueOnce({ ok: false, reason: 'copy failed' });
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(runFfmpegProcess.mock.calls[1][0].args).toEqual(expect.arrayContaining(['-c:a', 'aac']));

    vi.clearAllMocks();
    probeVideoDuration.mockResolvedValue(200);
    runFfmpegProcess.mockResolvedValue({ ok: false, reason: 'no audio stream' });
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'error', error: expect.stringMatching(/take the audio out/) });
    expect(createTrack).not.toHaveBeenCalled();
  });

  it('stops the audio extraction when cancelled during it', async () => {
    fetchPublicText.mockResolvedValue(null);
    fetchPublicBinary.mockImplementation(async (url) => (url.endsWith('.mp4') ? { buffer: Buffer.from('v'), contentType: 'video/mp4' } : null));
    runFfmpegProcess.mockImplementation(({ signal }) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve({ ok: false, reason: 'cancelled (SIGTERM)' }));
    }));
    const { jobId } = await startSunoImport(`https://suno.com/song/${ID}`);
    await vi.waitFor(() => expect(runFfmpegProcess).toHaveBeenCalled());
    expect(cancelSunoImport(jobId)).toBe(true);
    expect(await terminal()).toEqual({ type: 'canceled' });
    expect(runFfmpegProcess).toHaveBeenCalledTimes(1); // no transcode retry after a cancel
    expect(importUploadedTrack).not.toHaveBeenCalled();
  });

  it('ends as cancelled, creating no track, when cancelled mid-download', async () => {
    fetchPublicText.mockResolvedValue(null);
    let release;
    fetchPublicBinary.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { jobId } = await startSunoImport(`https://suno.com/song/${ID}`);
    await vi.waitFor(() => expect(fetchPublicBinary).toHaveBeenCalled());
    expect(cancelSunoImport(jobId)).toBe(true);
    expect(cancelSunoImport(jobId)).toEqual({ ok: false, code: 'ALREADY_TERMINAL' });
    release({ buffer: Buffer.from('x'), contentType: 'audio/mpeg' });
    expect(await terminal()).toEqual({ type: 'canceled' });
    expect(importUploadedTrack).not.toHaveBeenCalled();
  });

  it('refuses a link that is not a Suno song', async () => {
    await expect(startSunoImport('https://example.com/song/x')).rejects.toMatchObject({ status: 400, code: 'SUNO_URL_INVALID' });
  });
});

// The import over the real browser export, driven by a page that behaves like Suno's.
describe('startSunoImport through the PortOS Browser', () => {
  const log = vi.spyOn(console, 'log');
  const PRIVATE_PAGE = songPage({ id: ID, title: 'Unreleased', metadata: { prompt: 'draft words', tags: 'lo-fi' } });
  // Playwright's own bound on a wait whose condition never comes.
  const timesOut = (timeout) => new Promise((_, reject) => {
    setTimeout(() => reject(Object.assign(new Error('Timeout exceeded'), { name: 'TimeoutError' })), timeout);
  });

  /**
   * `redirectsTo` is where the song page moves by itself; `menu` whether the song's own menu shows;
   * `menuItem` whether it offers Download; `unlock` whether the dialog asks for an unlock;
   * `opensAfterMs` how long the page takes to open; `arrivesAfterMs` how long Suno takes to deliver the WAV.
   */
  function useBrowser({ redirectsTo = null, menu = true, menuItem = true, unlock = false, opensAfterMs = 0, arrivesAfterMs = 0, connect = null } = {}) {
    const page = new EventEmitter();
    const clicks = [];
    const selected = new Set(['MP3']);
    const download = {
      saveAs: (path) => writeFile(path, 'wav'), failure: async () => null, cancel: async () => {}, delete: async () => {},
    };
    Object.assign(page, {
      goto: () => new Promise((resolve) => { setTimeout(resolve, opensAfterMs); }),
      url: () => redirectsTo || `https://suno.com/song/${ID}`,
      content: async () => PRIVATE_PAGE,
      bringToFront: async () => {},
      close: vi.fn(async () => {}),
      waitForFunction: async (_fn, _arg, { timeout }) => (menu ? { jsonValue: async () => 'ready' } : timesOut(timeout)),
      // The song page as a finished song shows it here: no length, and the player's own progress bar.
      evaluate: async (_fn, arg) => (arg ? { onSongPage: true, hasSongLink: true, clocks: [], busyLabels: ['progress'], status: '' } : 'page'),
      locator: () => ({ click: async () => {}, waitFor: async () => {} }),
      getByRole: (role, { name }) => ({
        getAttribute: async (attr) => (attr === 'aria-pressed' ? String(selected.has(name)) : null),
        isVisible: async () => unlock,
        click: async ({ timeout }) => {
          if (role === 'menuitem') return menuItem ? undefined : timesOut(timeout);
          if (typeof name === 'string') { selected.has(name) ? selected.delete(name) : selected.add(name); return undefined; }
          clicks.push(String(name));
          setTimeout(() => page.emit('download', download), arrivesAfterMs);
          return undefined;
        },
      }),
    });
    generateSunoSong.mockImplementation((fields, deps) => realExport(fields, {
      ...deps, connect: connect || (async () => ({ browser: { close: async () => {} }, context: { newPage: async () => page } })),
      listDownloads: async () => ({ files: [] }), validateAudio: async () => true, readAudioSongId: async () => ID,
    }));
    return { page, clicks };
  }
  let realExport;
  let serializeBrowserOperation;
  const lines = () => broadcastSse.mock.calls.map(([, frame]) => frame.message).filter(Boolean);
  const shows = (message) => vi.waitFor(() => expect(lines().at(-1)).toMatch(message), { timeout: 5000 });
  const stoppedAt = () => log.mock.calls.map(([line]) => line).find((line) => line.includes('stopped at'));

  beforeEach(async () => {
    ({ generateSunoSong: realExport } = await vi.importActual('./musicVideo/autonomous/autonomousSuno.js'));
    ({ serializeBrowserOperation } = await vi.importActual('./musicVideo/publish/browser.js'));
    fetchPublicText.mockResolvedValue(null); // a private song: its public page and files give nothing
    fetchPublicBinary.mockResolvedValue(null);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => { vi.useRealTimers(); });

  // Run the clock until the import ends. Resolves the seconds it took. Time passes only while no file request is
  // in flight: a real disk is not on the fake clock, and a busy one would count against the import.
  const fileWorkPending = () => process.getActiveResourcesInfo().some((name) => name.startsWith('FSReq'));
  async function runToEnd() {
    const started = Date.now();
    const ended = () => broadcastSse.mock.calls.some(([, { type }]) => type !== 'progress');
    while (!ended() && Date.now() - started < 60_000) {
      do {
        for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
      } while (fileWorkPending());
      await vi.advanceTimersByTimeAsync(100);
    }
    return (Date.now() - started) / 1000;
  }

  it('waits for a WAV that takes Suno three minutes, saying so, and asks for it once', async () => {
    const { clicks } = useBrowser({ arrivesAfterMs: 180_000 });
    await startSunoImport(`https://suno.com/song/${ID}`);
    await shows(/Suno is preparing the WAV/);
    await vi.advanceTimersByTimeAsync(170_000);
    expect(lines().at(-1)).toMatch(/Suno is preparing the WAV/);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(clicks).toHaveLength(1);
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.wav$/), 'Unreleased.wav');
    expect(fetchPublicBinary).not.toHaveBeenCalled();
  });

  it('gives the page time to open on a busy machine', async () => {
    useBrowser({ opensAfterMs: 45_000 });
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await runToEnd()).toBeGreaterThan(45);
    expect(await terminal()).toMatchObject({ type: 'complete' });
  });

  it('ends at once when cancelled while Suno prepares the WAV, and closes its tab', async () => {
    const { page, clicks } = useBrowser({ arrivesAfterMs: 180_000 });
    const { jobId } = await startSunoImport(`https://suno.com/song/${ID}`);
    await shows(/Suno is preparing the WAV/);
    expect(cancelSunoImport(jobId)).toBe(true);
    expect(await terminal()).toEqual({ type: 'canceled' });
    await vi.waitFor(() => expect(page.close).toHaveBeenCalled());
    expect(clicks).toHaveLength(1);
    expect(fetchPublicBinary).not.toHaveBeenCalled();
    expect(createTrack).not.toHaveBeenCalled();
  });

  it('asks for a sign-in only when Suno showed its sign-in page', async () => {
    useBrowser({ redirectsTo: 'https://accounts.suno.com/sign-in' });
    await startSunoImport(`https://suno.com/song/${ID}`);
    const { error, livePath } = await terminal();
    expect(livePath).toBe('/browser/live/TAB1');
    expect(error).toMatch(/signed out of Suno.*Sign in to Suno in the PortOS Browser/);
    expect(stoppedAt()).toMatch(/stopped at open-song \(PUBLISH_LOGIN_REQUIRED\)/);
  });

  it.each([
    ['find-song-menu', { menu: false }, /own menu did not appear/],
    ['open-download', { menuItem: false }, /offered no Download/],
  ])('stops within 30 seconds when a page step hangs, naming %s to the user and in the log', async (step, options, message) => {
    useBrowser(options);
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await runToEnd()).toBeLessThan(30);
    const { error } = await terminal();
    expect(error).toMatch(message);
    expect(error).not.toMatch(/sign in/i);
    expect(stoppedAt()).toContain(`stopped at ${step} (SUNO_IMPORT_STEP_TIMEOUT)`);
    expect(log.mock.calls.flat().join('\n')).not.toMatch(/11111111-2222|Unreleased|suno\.com\/song/);
  });

  it.each([
    ['is signed out', { menu: false }],
    ['cannot be opened', { connect: async () => { throw new ServerError('PortOS Browser is unavailable.', { status: 503, code: 'PORTOS_BROWSER_UNAVAILABLE' }); } }],
    ['would have to spend an unlock', { unlock: true }],
  ])('imports a public song without an unlock within 30 seconds when the browser %s', async (_label, options) => {
    const { clicks } = useBrowser(options);
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Airplane Mode' }));
    fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('ID3audio'), contentType: 'audio/mpeg' });
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await runToEnd()).toBeLessThan(30);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(importUploadedTrack).toHaveBeenCalledWith(expect.stringMatching(/song\.mp3$/), 'Airplane Mode.mp3');
    expect(clicks).toEqual([]);
  });

  it('waits behind other browser work without spending the export\'s time, and can be cancelled there', async () => {
    let release;
    const busy = serializeBrowserOperation(() => new Promise((resolve) => { release = resolve; }));
    const { clicks } = useBrowser();
    await startSunoImport(`https://suno.com/song/${ID}`);
    await shows(/Waiting for the PortOS Browser to finish other work/);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(lines().at(-1)).toMatch(/Waiting for the PortOS Browser/);

    const other = await startSunoImport('https://suno.com/song/22222222-2222-4333-8444-555555555555');
    await vi.waitFor(() => expect(generateSunoSong).toHaveBeenCalledTimes(2));
    cancelSunoImport(other.jobId);
    expect(await terminal()).toEqual({ type: 'canceled' });
    broadcastSse.mockClear();

    release();
    await busy;
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(clicks).toHaveLength(1);
  });

  it('takes the public audio of a public song when the browser stays busy for two minutes', async () => {
    let release;
    const busy = serializeBrowserOperation(() => new Promise((resolve) => { release = resolve; }));
    const { clicks } = useBrowser();
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Airplane Mode' }));
    fetchPublicBinary.mockResolvedValue({ buffer: Buffer.from('ID3audio'), contentType: 'audio/mpeg' });
    await startSunoImport(`https://suno.com/song/${ID}`);
    await shows(/Waiting for the PortOS Browser/);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    release();
    await busy;
    expect(clicks).toEqual([]);
  });
});

describe('readSunoSongStyle', () => {
  it('returns the full style of an earlier import, and keeps the public one when the browser is signed out', async () => {
    fetchPublicText.mockResolvedValue(songPage({ id: ID, title: 'Cutting', metadata: { tags: 'synth-pop' } }));
    readSunoSongPage.mockResolvedValueOnce(songPage({ id: ID, metadata: { tags: 'synth-pop', negative_tags: 'metal' } }));
    await expect(readSunoSongStyle(`https://suno.com/song/${ID}`)).resolves.toEqual({ style: 'synth-pop, -metal', excludedStylesKnown: true });
    await expect(readSunoSongStyle(`https://suno.com/song/${ID}`)).resolves.toEqual({ style: 'synth-pop', excludedStylesKnown: false });
  });

  it('refuses a link that is not a Suno song, or a song with no style', async () => {
    await expect(readSunoSongStyle('https://example.com/song/x')).rejects.toMatchObject({ status: 400 });
    fetchPublicText.mockResolvedValue(null);
    await expect(readSunoSongStyle(`https://suno.com/song/${ID}`)).rejects.toMatchObject({ status: 404 });
  });
});

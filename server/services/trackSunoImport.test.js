import { describe, it, expect, vi, beforeEach } from 'vitest';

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
vi.mock('../lib/safeUrlFetch.js', () => ({ fetchPublicText: vi.fn(), fetchPublicBinary: vi.fn(), resolvePublicUrl: vi.fn() }));

const { ServerError } = await import('../lib/errorHandler.js');
const { broadcastSse } = await import('../lib/sseUtils.js');
const { probeVideoDuration, runFfmpegProcess } = await import('../lib/ffmpeg.js');
const { fetchPublicText, fetchPublicBinary, resolvePublicUrl } = await import('../lib/safeUrlFetch.js');
const { importUploadedTrack } = await import('./pipeline/musicLibrary.js');
const { generateSunoSong, readSunoSongPage } = await import('./musicVideo/autonomous/autonomousSuno.js');
const { createTrack, listTracks, updateTrack } = await import('./tracks/index.js');
const { startSunoImport, cancelSunoImport, readSunoSongStyle, __testing } = await import('./trackSunoImport.js');

const ID = '11111111-2222-4333-8444-555555555555';
const songPage = (record) => `<script>self.__next_f.push([1,${JSON.stringify(`5:${JSON.stringify(record)}\n`)}])</script>`;

// A browser export that lands a file through the import's importAudio.
const exportsFile = (page) => async (_fields, deps) => {
  if (page) deps.onSongPage(page);
  const { mkdtemp, writeFile, rm } = await import('fs/promises');
  const srcDir = await mkdtemp(`${(await import('os')).tmpdir()}/suno-test-`);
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

  it('reads the excluded styles from the signed-in page when the public page leaves them out', async () => {
    fetchPublicText.mockResolvedValue(songPage({
      id: ID, title: 'Cutting', audio_url: `https://cdn1.suno.ai/${ID}.mp3`, metadata: { prompt: 'words', tags: 'synth-pop' },
    }));
    readSunoSongPage.mockResolvedValue(songPage({ id: ID, title: 'Cutting', metadata: { prompt: 'words', tags: 'synth-pop', negative_tags: 'metal, cutesy' } }));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(readSunoSongPage).toHaveBeenCalledWith(ID, expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'synth-pop, -metal, -cutesy' }));
  });

  it('skips the signed-in read when the public page states the excluded styles', async () => {
    fetchPublicText.mockResolvedValue(songPage({
      id: ID, title: 'Cutting', audio_url: `https://cdn1.suno.ai/${ID}.mp3`, metadata: { tags: 'synth-pop', negative_tags: '' },
    }));
    await startSunoImport(`https://suno.com/song/${ID}`);
    expect(await terminal()).toMatchObject({ type: 'complete' });
    expect(readSunoSongPage).not.toHaveBeenCalled();
    expect(createTrack).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'synth-pop' }));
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
    expect(await terminal()).toMatchObject({ type: 'error', error: expect.stringMatching(/would not hand over/) });
    expect(createTrack).not.toHaveBeenCalled();
  });

  it.each([
    ['an HTML page', { buffer: Buffer.from('<html>Just a moment…</html>'), contentType: 'text/html; charset=utf-8' }, /would not hand over/],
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
    expect(generateSunoSong).toHaveBeenCalledWith({}, expect.objectContaining({ songIds: [ID], signal: expect.any(AbortSignal), timeoutMs: 90_000 }));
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

  it('falls back to the public video when the browser export waits past its budget', async () => {
    const { browserWaitMs } = __testing.limits;
    __testing.limits.browserWaitMs = 20;
    try {
      fetchPublicText.mockResolvedValue(null); // private-looking page: the browser goes first
      fetchPublicBinary.mockImplementation(async (url) => (url.endsWith('.mp4') ? { buffer: Buffer.from('v'), contentType: 'video/mp4' } : null));
      let exportSignal;
      generateSunoSong.mockImplementation((_fields, deps) => { exportSignal = deps.signal; return new Promise(() => {}); });
      await startSunoImport(`https://suno.com/song/${ID}`);
      expect(await terminal()).toMatchObject({ type: 'complete' });
      expect(fetchPublicBinary.mock.calls.map(([url]) => url)).toContain(`https://cdn1.suno.ai/${ID}.mp4`);
      // The still-queued export is told to stand down.
      expect(exportSignal.aborted).toBe(true);
    } finally {
      __testing.limits.browserWaitMs = browserWaitMs;
    }
  });

  it('cancels at once while the browser export waits its turn in the shared browser queue', async () => {
    fetchPublicText.mockResolvedValue(null); // private song: the browser export goes first
    fetchPublicBinary.mockResolvedValue(null);
    generateSunoSong.mockImplementation(() => new Promise(() => {})); // queued behind another browser job
    const { jobId } = await startSunoImport(`https://suno.com/song/${ID}`);
    await vi.waitFor(() => expect(generateSunoSong).toHaveBeenCalled());
    expect(cancelSunoImport(jobId)).toBe(true);
    expect(await terminal()).toEqual({ type: 'canceled' });
    expect(fetchPublicBinary.mock.calls.map(([url]) => url)).not.toContain(`https://cdn1.suno.ai/${ID}.mp4`);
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

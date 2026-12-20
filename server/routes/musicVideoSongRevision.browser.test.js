/** Real UI, HTTP persistence and sockets; Suno only is a test double. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { Server } from '../lib/realtime/server.js';
import { mkdir, writeFile, symlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium } from 'playwright-core';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../lib/mockPathsDataRoot.js';
import { waitForAbort } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { browserSuiteCanRun, resolveTestChrome, resolveClientBundler } from '../lib/browserSuiteGate.js';
import { buildRecordedViteFixture, createRecordedStaticServer } from '../../scripts/lib/browserServedFiles.js';
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-song-browser-') }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({}), settingsEvents: new EventEmitter() }));
const { _testChromeCaptureArgs, _waitForTestChrome, _cleanupTestBrowser, _testBrowserCleanupSettled, _createTestArtifactsRoot } = await import('../services/htmlComposition/testBrowserCleanup.js');
const chrome = resolveTestChrome();
const client = resolve(import.meta.dirname, '../../client');
const bundler = resolveClientBundler(resolve(client, '..'));
const canRun = browserSuiteCanRun('song revision browser suite', { Chrome: chrome, 'client workspace dependencies': bundler }, { onUnavailable: cleanupTempDataRoots });
// Prerequisite discovery may initialize mocked paths; skipped suites have no cleanup hooks.
let browser, artifacts, proc, server, io, songs, musicVideoEvents;
const detachedChromeProcessGroupId = () => process.platform === 'win32' ? undefined : proc?.pid;
const fixtureCleanup = new AbortController();
const broadcast = event => io.emit('music-video:song-revision', event);
afterAll(async () => {
  let cleanupError;
  const recordCleanupError = error => { cleanupError = cleanupError ? new AggregateError([cleanupError, error], 'Song revision fixture cleanup failed') : error; };
  musicVideoEvents?.off('song-revision', broadcast);
  fixtureCleanup.abort();
  try { await songs?.__testing.settle(); } catch (error) { recordCleanupError(error); }
  try { songs?.__setSongRevisionDepsForTests(); } catch (error) { recordCleanupError(error); }
  try { await _cleanupTestBrowser({ browser, proc, artifacts, detachedProcessGroupId: detachedChromeProcessGroupId(), cleanup: () => {} }); }
  catch (error) { recordCleanupError(error); }
  try {
    if (io) await new Promise((resolve, reject) => io.close(error => error ? reject(error) : resolve()));
    else if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } catch (error) { recordCleanupError(error); }
  if (!cleanupError && _testBrowserCleanupSettled(proc)) {
    try { cleanupTempDataRoots(); } catch (error) { recordCleanupError(error); }
  }
  if (cleanupError) throw cleanupError;
}, 30000);

describe.skipIf(!canRun)('song revision in Chrome (client dependencies required)', () => {
  it('forks, edits, generates, listens and selects without altering the previous version', async () => {
    // Load data-owning modules only when this browser workflow will actually run.
    const { PATHS } = await import('../lib/paths.js');
    const { default: router } = await import('./musicVideo/index.js');
    const store = await import('../services/musicVideo/projects/projects.js');
    songs = await import('../services/musicVideo/songRevision.js');
    ({ musicVideoEvents } = await import('../services/musicVideo/events.js'));
    await mkdir(PATHS.music, { recursive: true });
    const wav = Buffer.alloc(44 + 32000);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(32000, 40);
    for (let i = 0; i < 16000; i++) wav.writeInt16LE(Math.round(Math.sin(i * Math.PI * 440 / 16000) * 1000), 44 + i * 2);
    await writeFile(join(PATHS.music, 'synthetic.wav'), wav);
    const original = await store.createProject({ name: 'Example film', uploadedAudioFilename: 'original.wav', composition: { mode: 'code' } });
    await store.updateProject(original.id, { lyricCues: [{ id: 'line', text: 'Old lyric' }] });
    await store.mutateProjectRecord(original.id, p => ({ project: { ...p, productionReview: { draft: {
      cast: 'Figure', environments: 'Room', visualLanguage: 'Paper', motionLanguage: 'Walk', guideArtifactId: null,
      lyricsMode: 'vocal', timingStatus: 'provisional', timingNotes: '', storyboard: [],
    } } } }));
    const before = await store.getProject(original.id);
    let creates = 0;
    let generationMode = 'success';
    // Selecting a candidate starts its re-time job; this suite covers selection only.
    songs.__setSongRevisionDepsForTests({ startRetime: async () => null, generate: async (_fields, opts) => {
      if (!opts.songIds) { creates++; await opts.onSubmitted(['candidate-a', 'candidate-b']); }
      if (generationMode === 'failed') throw new Error('Synthetic download failure');
      if (generationMode === 'held') {
        // Cancellation can win while onSubmitted persists. Never miss an abort
        // that happened before this wait, and let failed-test cleanup drain it.
        await waitForAbort(AbortSignal.any([opts.signal, fixtureCleanup.signal]));
        throw new Error('Canceled');
      }
      return { songId: opts.songIds?.[0] || 'candidate-b', filename: 'synthetic.wav' };
    } });
    const ui = join(PATHS.data, 'ui'); await mkdir(ui, { recursive: true });
    await symlink(join(client, 'node_modules'), join(ui, 'node_modules'), 'dir');
    const entry = `import React,{useState} from 'react';import{createRoot}from'react-dom/client';import{createBrowserRouter,RouterProvider,useNavigate}from'${client}/src/lib/router/index.js';import Panel from '${client}/src/components/musicVideo/SongRevisionPanel.jsx';import ReviewPanel from '${client}/src/components/musicVideo/ProductionReviewPanel.jsx';import useReview from '${client}/src/components/musicVideo/hooks/useMusicVideoProductionReview.js';import{cloneMusicVideoProject}from'${client}/src/services/apiMusicVideo.js';const STEPS=[['art','Look step'],['storyboard','Storyboard step'],['proof','Make step']];function App(){const[p,setP]=useState(${JSON.stringify(before)});const[stage,setStage]=useState('art');const planning=useState(null);const nav=useNavigate();const review=useReview({project:p,replaceProject:setP});return <main style={{maxWidth:1000,margin:'auto',padding:20}}><Panel key={p.id} project={p} onUpdated={setP} onFork={()=>cloneMusicVideoProject(p.id).then(next=>{setP(next);nav('/music-video/'+next.id+'/setup')})}/><nav>{STEPS.map(([id,name])=><button key={id} type="button" aria-pressed={stage===id} onClick={()=>setStage(id)}>{name}</button>)}</nav><ReviewPanel key={'review-'+p.id+'-'+stage} project={p} review={review} stage={stage} planning={planning} onOpenArtifact={()=>{}}/></main>}createRoot(document.getElementById('root')).render(<RouterProvider router={createBrowserRouter([{path:'*',element:<App/>}])}/>);`;
    await writeFile(join(ui, 'entry.jsx'), `import ${JSON.stringify(join(client, 'src/index.css'))};\n` + entry);
    await writeFile(join(ui, 'index.html'), '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/entry.jsx"></script></body></html>');
    const { build, react, tailwind } = await import('../../client/src/test/clientBundler.js');
    await buildRecordedViteFixture({
      build,
      recordedRoot: client,
      temp: ui,
      config: { configFile: false, root: ui, publicDir: join(client, 'public'), plugins: [react()], css: { postcss: { plugins: [tailwind({ base: client })] } }, build: { outDir: join(ui, 'dist') }, logLevel: 'warn' },
    });
    const app = express(); const staticFiles = createRecordedStaticServer(express); app.use(express.json()); app.use('/api/music-video', router); app.use('/data/music', staticFiles.serve(PATHS.music)); app.use(staticFiles.serve(join(ui, 'dist'))); app.use(errorMiddleware);
    server = await staticFiles.start(app);
    io = new Server(server); musicVideoEvents.on('song-revision', broadcast);
    proc = spawn(chrome, _testChromeCaptureArgs(join(PATHS.data, 'chrome')), { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' });
    artifacts = _createTestArtifactsRoot();
    browser = await chromium.connectOverCDP(await _waitForTestChrome(proc), { artifactsDir: artifacts.path });
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(async () => Promise.all(['Inter-Regular.woff2', 'Inter-Medium.woff2', 'Inter-SemiBold.woff2', 'Inter-Bold.woff2', 'IBMPlexMono-Regular.woff2', 'IBMPlexMono-Medium.woff2', 'IBMPlexMono-SemiBold.woff2', 'GeistPixel-Square.woff2', 'GeistPixel-Grid.woff2'].map(async file => (await fetch(`/fonts/${file}`)).ok)))).toEqual(Array(9).fill(true));
    await page.getByRole('button', { name: 'Fork & revise song' }).click();
    await page.getByLabel('Suno musical style').fill('Bright synth pop');
    await page.getByLabel('Revision lyrics').fill('[Verse]\nNew lyric');
    await page.getByRole('button', { name: 'Save song draft' }).click();
    await page.getByText('Song revision: draft', { exact: true }).waitFor(); expect(creates).toBe(0);
    await page.getByRole('button', { name: 'Generate with Suno — uses credits' }).click();
    await page.getByText('Song revision: review', { exact: true }).waitFor();
    expect(await page.getByRole('button', { name: 'Use candidate 1' }).isDisabled()).toBe(true);
    await page.getByLabel('Listen to candidate 1').evaluate(audio => audio.play());
    await page.getByRole('button', { name: 'Use candidate 1' }).click();
    await page.getByText('Song revision: selected', { exact: true }).waitFor(); expect(creates).toBe(1);
    const selected = await store.getProject(new URL(page.url()).pathname.split('/')[2]);
    expect(selected).toMatchObject({ uploadedAudioFilename: 'synthetic.wav', audioAnalysis: null, trackId: null });
    expect(selected.lyricCues[0].text).toBe('New lyric'); expect(await store.getProject(original.id)).toEqual(before);
    const { importDocumentTemplate } = await import('../services/musicVideo/composition/compositionDocument.js');
    const { productionAlignmentBasis } = await import('../services/musicVideo/productionReview.js');
    const doc = await importDocumentTemplate(selected.id, 'layered');
    musicVideoEvents.emit('song-revision', { projectId: selected.id, project: doc.project });
    await page.getByRole('button', { name: 'Storyboard step', exact: true }).click();
    await page.getByText('Edit storyboard shots', { exact: true }).click();
    const manifest = { documentDirectory: doc.document.directory, audioBasis: productionAlignmentBasis(doc.project), sourceFile: 'engine.js',
      shots: [{ id: 'authored-shot', sceneId: null, startSec: 0, endSec: 1, lyricCueIds: [], action: 'Open door', staging: 'Figure left', camera: 'Track', transition: 'Cut' }] };
    const upload = () => page.getByLabel('Import document shot manifest', { exact: true }).setInputFiles({ name: 'shots.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(manifest)) });
    await upload();
    await page.getByText('authored-shot — document source shot', { exact: true }).waitFor();
    // A bound document shot manifest blocks drafting on the Look step.
    await page.getByRole('button', { name: 'Look step', exact: true }).click();
    await page.getByText('Edit art direction and visual guide', { exact: true }).click();
    expect(await page.getByRole('button', { name: 'Draft art direction and shots' }).isDisabled()).toBe(true);
    await page.getByRole('button', { name: 'Storyboard step', exact: true }).click();
    await page.getByText('Edit storyboard shots', { exact: true }).click(); // the form renders on first open
    const replacement = await importDocumentTemplate(selected.id, 'layered');
    musicVideoEvents.emit('song-revision', { projectId: selected.id, project: replacement.project });
    await page.waitForFunction(directory => document.body.textContent.includes(directory), replacement.document.directory);
    await upload();
    await page.getByRole('alert').filter({ hasText: 'composition version changed' }).waitFor();
    expect((await store.getProject(selected.id)).productionReview.documentStoryboard.directory).toBe(doc.document.directory);

    const priorVersion = await store.getProject(selected.id);
    await page.getByRole('button', { name: 'Fork & revise song' }).click();
    await page.getByLabel('Revision lyrics').fill('Another revision');
    await page.getByRole('button', { name: 'Save song draft' }).click();
    await page.getByText('Song revision: draft', { exact: true }).waitFor();
    generationMode = 'failed';
    await page.getByRole('button', { name: 'Generate with Suno — uses credits' }).click();
    await page.getByText('Song revision: failed', { exact: true }).waitFor();
    expect(creates).toBe(2);
    generationMode = 'success';
    await page.getByRole('button', { name: 'Resume candidate downloads' }).click();
    await page.getByText('Song revision: review', { exact: true }).waitFor();
    expect(creates).toBe(2);
    await page.getByRole('button', { name: 'Cancel song revision' }).click();
    await page.getByText('Song revision: canceled', { exact: true }).waitFor();
    await page.getByLabel('Revision lyrics').fill('Cancel this pending generation');
    await page.getByRole('button', { name: 'Save song draft' }).click();
    await page.getByText('Song revision: draft', { exact: true }).waitFor();
    generationMode = 'held';
    await page.getByRole('button', { name: 'Generate with Suno — uses credits' }).click();
    await page.getByText('Song revision: generating', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Cancel song revision' }).click();
    await page.getByText('Song revision: canceled', { exact: true }).waitFor();
    await songs.__testing.settle();
    const lastVersion = await store.getProject(new URL(page.url()).pathname.split('/')[2]);
    expect(lastVersion.uploadedAudioFilename).toBe('synthetic.wav');
    expect(lastVersion.songRevisionHistory.at(-1).status).toBe('canceled');
    expect(await store.getProject(selected.id)).toEqual(priorVersion);
    expect(await store.getProject(original.id)).toEqual(before);

    for (const width of [1000, 360]) {
      await page.setViewportSize({ width, height: 900 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
    expect(errors).toEqual([]);
  }, 60000);
});

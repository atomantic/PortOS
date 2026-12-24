/** Renders of the scene: its film, stills of that film, and looks from cameras of their own for whoever checks it. */
import { readWorldScene, sceneStillsAt } from './sceneAssembly.js';

const TERMINAL = new Set(['done', 'error', 'canceled']);

/** Wait for one of the scene film's Blender jobs to finish; Stop cancels it. Throws unless it ends done. */
async function waitForFilmJob(filmId, owner, jobId, signal) {
  const [{ codeAnimationEvents }, { blenderJobEntry }, { cancelBlenderJob }] = await Promise.all([
    import('../codeAnimation/events.js'), import('../film/jobs.js'), import('../film/queue.js'),
  ]);
  const settled = await new Promise((resolve, reject) => {
    const finish = (fn) => {
      codeAnimationEvents.off('film', onEvent);
      signal.removeEventListener('abort', onAbort);
      fn();
    };
    const check = (job) => { if (job && TERMINAL.has(job.status)) finish(() => resolve(job)); };
    const onEvent = (event) => { if (event.projectId === filmId && event.kind === 'job' && event.job?.id === jobId) check(event.job); };
    const onAbort = () => {
      Promise.resolve().then(() => cancelBlenderJob(owner, jobId)).catch(() => {});
      finish(() => reject(signal.reason ?? new Error('aborted')));
    };
    if (signal.aborted) { onAbort(); return; }
    codeAnimationEvents.on('film', onEvent);
    signal.addEventListener('abort', onAbort, { once: true });
    // A job that finished before the listener was added is read from the registry.
    const entry = blenderJobEntry(owner, jobId);
    if (!entry) finish(() => reject(new Error('The scene render job was lost.')));
    else check(entry.job);
  });
  if (settled.status !== 'done') throw new Error(settled.error || `The scene ${settled.kind} was ${settled.status === 'canceled' ? 'canceled' : 'not finished'}.`);
}

/** Whether something is at work on the scene's film, which a person can also render from the film's own page. */
export async function isSceneFilmRendering(projectId) {
  const [{ owner }, { activeBlenderJobs }] = await Promise.all([readWorldScene(projectId), import('../film/jobs.js')]);
  return activeBlenderJobs(owner).length > 0;
}

/** Bring the film up to date with the scene and render its shots. When one fails, the rest still finish before this throws. */
async function renderFilmShots(filmId, owner, signal, options) {
  const [{ startBlenderSync }, { enqueueBlenderRenders }] = await Promise.all([import('../film/sync.js'), import('../film/queue.js')]);
  signal.throwIfAborted();
  const sync = await startBlenderSync(owner);
  await waitForFilmJob(filmId, owner, sync.job.id, signal);
  signal.throwIfAborted();
  const { jobs } = await enqueueBlenderRenders(owner, options);
  const failed = (await Promise.allSettled(jobs.map((job) => waitForFilmJob(filmId, owner, job.id, signal)))).find(({ status }) => status === 'rejected');
  if (failed) throw failed.reason;
}

/**
 * A still of each of the film's shots, for the Scene page. With `times` (song seconds) it renders those moments
 * instead, in whichever shot holds each, and returns `sceneStillsAt` for them.
 */
export async function renderSceneStills(filmId, owner, signal, times = null) {
  await renderFilmShots(filmId, owner, signal, { quality: 'still', ...(times ? { times } : {}) });
  return times && sceneStillsAt(owner, times);
}

/**
 * The scene's film: a preview of every shot that has none or has changed. `final` renders them in full quality
 * instead and joins them into one video, which Media History keeps.
 */
export async function renderSceneFilm(projectId, { final = false, signal }) {
  const { project, owner } = await readWorldScene(projectId);
  const { filmId } = project.scene;
  await renderFilmShots(filmId, owner, signal, { quality: final ? 'final' : 'preview' });
  if (!final) return;
  const { startFilmCut } = await import('../codeAnimation/filmCut.js');
  signal.throwIfAborted();
  const { job } = await startFilmCut(owner, { quality: 'final' });
  await waitForFilmJob(filmId, owner, job.id, signal);
}

/**
 * Render `looks`, `[{ id, watch: { framing, subject }, start, end, times }]`, into `dir`: the files of each, in the order
 * of its times. The film's own stills are renewed first, since the scene has just changed.
 */
export async function renderSceneLooks(filmId, owner, signal, looks, dir) {
  await renderSceneStills(filmId, owner, signal);
  const { enqueueBlenderLooks } = await import('../film/queue.js');
  signal.throwIfAborted();
  const { job, files } = await enqueueBlenderLooks(owner, { looks: looks.map(({ id, watch, start, end, times }) => ({ id, watch, start, end, times })), dir });
  await waitForFilmJob(filmId, owner, job.id, signal);
  return files;
}

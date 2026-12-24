/** Pictures of the scene film for whoever checks the scene: stills of the film itself, and looks from cameras of their own. */
import { sceneStillsAt } from './sceneAssembly.js';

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

/**
 * Bring the film up to date with the scene and render a still of each of its shots, for the Scene page. With `times`
 * (song seconds) it renders those moments instead, in whichever shot holds each, and returns `sceneStillsAt` for them.
 */
export async function renderSceneStills(filmId, owner, signal, times = null) {
  const [{ startBlenderSync }, { enqueueBlenderRenders }] = await Promise.all([import('../film/sync.js'), import('../film/queue.js')]);
  signal.throwIfAborted();
  const sync = await startBlenderSync(owner);
  await waitForFilmJob(filmId, owner, sync.job.id, signal);
  signal.throwIfAborted();
  const { jobs } = await enqueueBlenderRenders(owner, { quality: 'still', ...(times ? { times } : {}) });
  await Promise.all(jobs.map((job) => waitForFilmJob(filmId, owner, job.id, signal)));
  return times && sceneStillsAt(owner, times);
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

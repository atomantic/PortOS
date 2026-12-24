/** Wait for a requested catalog image and its attachment, with cancellation tied to the world job. */
import { LOCAL_SURFACE_MAP_MODE } from '../../lib/catalog/catalogSurfaceMaps.js';
import { describeMapSource, worldImageSource } from '../../lib/worldBuilder/mapSource.js';

async function waitForImage(jobId, signal) {
  const [{ cancelJob, getJob, mediaJobEvents }, { catalogImagesSettled }] = await Promise.all([
    import('../mediaJobQueue/index.js'), import('../catalog/catalogImageAttachHook.js'),
  ]);
  const events = ['completed', 'failed', 'canceled'];
  const job = await new Promise((resolve, reject) => {
    const cleanup = () => {
      for (const event of events) mediaJobEvents.off(event, check);
      signal.removeEventListener('abort', stop);
    };
    const stop = () => {
      cleanup();
      void cancelJob(jobId).catch((error) => console.log(`⚠️ Could not stop the image: ${error.message}`));
      reject(signal.reason);
    };
    const check = (candidate) => {
      if (candidate?.id !== jobId || !events.includes(candidate.status)) return;
      cleanup();
      resolve(candidate);
    };
    for (const event of events) mediaJobEvents.on(event, check);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    else check(getJob(jobId));
  });
  if (!job.result?.filename || job.status !== 'completed') throw new Error(job.error?.message || job.error || 'The image was not made. Try again.');
  await catalogImagesSettled();
  return { filename: job.result.filename, prompt: job.params?.prompt, additions: job.params?.promptAdditions };
}

export async function prepareImage(item, step, source, signal, redraw) {
  const [{ generateCatalogView, generateCatalogSurfaceMap }, { getSettings }] = await Promise.all([
    import('../catalog/catalogSurfaceMaps.js'), import('../settings.js'),
  ]);
  const settings = await getSettings();
  // Local depth estimates distance only. Views and normals use the catalog's configured image service.
  const { id: mode, reason } = step.type === 'depth' ? describeMapSource(source, settings) : worldImageSource(source, settings);
  if (reason) throw new Error(`${reason} Check the image settings.`);
  signal.throwIfAborted();
  const queued = step.kind === 'view'
    ? await generateCatalogView(item.id, { slot: step.view, mode }, { description: item.description })
    : await generateCatalogSurfaceMap(item.id, { mediaKey: item.pictures[step.view], type: step.type, mode }, { waitLocal: mode === LOCAL_SURFACE_MAP_MODE, signal });
  const result = queued.jobId ? await waitForImage(queued.jobId, signal) : queued;
  signal.throwIfAborted();
  if (!result.filename) throw new Error(result.error || 'The image could not be saved.');
  if (redraw && item.pictures[step.view]) {
    const { updateMediaLibrary } = await import('../catalogDB/media.js');
    const changed = await updateMediaLibrary(item.id, result.filename, 'reference', { view: { slot: step.view } },
      { replaceViewKey: item.pictures[step.view] });
    if (!changed) throw new Error('That view changed while drawing. The newer picture was kept.');
  }
  return { ...result, mode };
}

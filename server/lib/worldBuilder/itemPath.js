/** Derive the five steps, next operation and card action from saved references and the latest model work. */
import { VIEW_SLOTS } from '../catalog/catalogSurfaceMaps.js';

const tries = ['', 'first', 'second', 'third', 'fourth', 'fifth'];
const active = (job) => job.status === 'queued' || job.status === 'running';

function progress(job, next, now) {
  if (job.status === 'queued') return 'Waiting in line';
  if (job.stage) return job.stage;
  if (job.redraw) return `Drawing the ${job.redraw} view`;
  if (job.kind === 'prepare' && !job.prompt && next.label) return next.label;
  const previous = job.attempts?.at(-1);
  const checking = previous?.publishable && !previous.review;
  const attempt = (job.attempts?.length || 0) + (checking ? 0 : 1);
  const minutes = Math.floor((now - Date.parse(job.startedAt)) / 60000);
  const action = checking ? 'Checking the model' : job.kind === 'rig' ? 'Adding movement' : job.brief ? 'Changing the model' : 'Building';
  return [action, attempt > 1 && `${tries[attempt] || attempt} try`, minutes > 0 && `${minutes} min`].filter(Boolean).join(', ');
}

/** Only passing maps of the current three views count. A shared published model can be used without recreating its inputs. */
export function itemPath(item, jobs = [], now = 0, { rebuild = false } = {}) {
  const missing = VIEW_SLOTS.find((view) => !item.pictures[view]);
  const maps = VIEW_SLOTS.flatMap((view) => ['depth', 'normals'].map((type) => ({ view, type })));
  const missingMaps = maps.filter(({ view, type }) => !item.maps.some((m) => m.view === view && m.type === type && m.ok));
  const map = missingMaps[0];
  const steps = {
    picture: Boolean(item.imageKey),
    views: !missing,
    depth: !map,
    size: Boolean(item.dimensions),
    model: Boolean(item.model && !item.model.stale),
  };
  const needsInput = !steps.picture && !item.description;
  let next;
  if (item.model?.needsCopy && !rebuild) next = { kind: 'save', label: 'Saving the model on the item' };
  else if (steps.model && !rebuild) next = { kind: 'done' };
  else if (needsInput) next = { kind: 'input' };
  else if (missing) next = { kind: 'view', view: missing, label: `Drawing the ${missing} view, ${VIEW_SLOTS.indexOf(missing) + 1} of 3` };
  else if (map) next = { kind: 'map', ...map, label: `Making the ${map.view} ${map.type === 'depth' ? 'depth' : 'normal'} map, ${maps.indexOf(map) + 1} of 6` };
  else if (!steps.size) next = { kind: 'size', label: 'Estimating real size' };
  else next = { kind: 'build', label: 'Building' };

  const current = jobs.findLast(active);
  const last = jobs.at(-1);
  const count = item.model?.findings?.length || 0;
  let status = next.kind === 'input' ? 'Needs a picture or a description'
    : next.kind === 'done' ? `Model ready${count ? `. The check suggests ${count} change${count === 1 ? '' : 's'}` : ''}`
    : next.kind === 'save' ? 'Model ready. Save a copy on the item.'
    : next.kind === 'build' ? 'Ready to build'
    : next.kind === 'size' ? 'Ready to estimate real size'
    : next.kind === 'map' ? 'Ready to add depth'
    : !steps.picture ? 'Ready to draw from your description' : 'Ready to draw the views';
  if (current) status = progress(current, next, now);
  else if (last?.status === 'failed' && (!steps.model || last.blenderModelId === item.model.id || (!item.model.shared && last.kind === 'prepare'))) {
    status = steps.model ? `Model ready. ${last.error}` : `Stopped: ${last.error}`;
  } else if (last?.status === 'canceled' && !steps.model) status = 'Stopped. You can continue where you left off.';
  else if (item.model?.stale) status = 'The pictures changed. Make the model again to use them.';
  const action = current ? 'stop' : next.kind === 'input' ? 'edit' : next.kind === 'done' ? 'show' : next.kind === 'save' ? 'save' : 'prepare';
  return {
    steps, next, status, action,
    needsImages: Boolean(missing) || missingMaps.some((m) => m.type === 'normals'),
    activeId: current?.id || null,
    label: { stop: 'Stop', edit: 'Add details', show: 'See the model', save: 'Save the model', prepare: 'Make the model' }[action],
  };
}

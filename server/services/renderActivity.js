/**
 * Renders and other detached jobs this process runs outside the media job queue:
 * music-video, film and timeline renders, publishing-kit builds, Code Animation
 * and HTML Pages runs, yt-dlp downloads, song analysis, voice training, exports
 * and Homebrew jobs. Any job that outlives its request and would be lost to a
 * restart holds a slot here: the system idle verdict (lib/systemIdle.js), the
 * update preflight and Live activity read only this, so without one the updater
 * restarts the server through it.
 *
 * A leaf on purpose: each render module keeps its in-flight slots in a map made
 * here, so reading the list never imports the render code (a module that never
 * loaded has nothing running), and a slot opening or closing invalidates the
 * shared activity snapshot like any other lifecycle edge.
 */

import { randomUUID } from 'node:crypto';
import { maintenance } from '../lib/maintenanceAdmission.js';
import { noteSystemActivity } from './systemActivityNotify.js';

const kinds = new Map();

/**
 * A Map of one kind's in-flight render slots that counts toward system activity
 * and notes each slot opening and closing. `noun` names one slot in blocker
 * lines ("music video render"); `link(key, value)` is the page that owns a slot.
 * `shellSession(key, value)` names the Shell session a slot is driving right now
 * (a harness run in a PTY), so Live activity can open that exact session.
 * `queued(key, value)` marks a slot that waits for its turn; it opens again,
 * with its own start time, when it is set to a value that no longer waits.
 */
export function trackedRenderMap(kind, { noun = 'render', link = () => null, shellSession = () => null, queued = () => false, admission = null } = {}) {
  const map = new Map();
  const activity = new Map();
  const permits = new Map();
  const set = map.set.bind(map);
  const remove = map.delete.bind(map);
  map.set = (key, value) => {
    const opened = !map.has(key);
    const started = !opened && queued(key, map.get(key)) && !queued(key, value);
    if (opened && admission) permits.set(key, admission.admit(`render:${kind}`, String(key), { continuation: true }));
    set(key, value);
    if (opened || started) {
      // Slot keys can contain local identifiers, and several slots may share a link.
      activity.set(key, { id: activity.get(key)?.id ?? randomUUID(), startedAt: new Date().toISOString() });
      noteSystemActivity('render', 'start');
    }
    return map;
  };
  const releaseSlot = (key) => {
    const closed = remove(key);
    if (!closed) return { closed: false, settled: Promise.resolve() };
    const permit = permits.get(key);
    permits.delete(key);
    const settled = permit ? permit.finish() : Promise.resolve();
    activity.delete(key);
    noteSystemActivity('render', countActiveRenders() ? 'completion' : 'drained');
    return { closed: true, settled };
  };
  map.delete = (key) => {
    const { closed, settled } = releaseSlot(key);
    if (closed) void settled;
    return closed;
  };
  map.release = async (key) => {
    const { closed, settled } = releaseSlot(key);
    await settled;
    return closed;
  };
  map.run = (key, fn) => { const permit = permits.get(key); return permit ? permit.run(fn) : fn(); };
  map.markUnsettled = key => permits.get(key)?.markUnsettled();
  kinds.set(kind, { map, activity, noun, link, shellSession, queued });
  return map;
}

/** Every tracked render: `{ kind, id, noun, to, startedAt, shellSessionId }`, with `queued: true` on one that waits. */
export function listActiveRenders({ ignoreRender } = {}) {
  const renders = [];
  for (const [kind, { map, activity, noun, link, shellSession, queued }] of kinds) {
    for (const [key, value] of map) {
      if (ignoreRender?.kind === kind && ignoreRender.key === key) continue;
      renders.push({
        ...activity.get(key),
        kind, noun, to: link(key, value) || null, shellSessionId: shellSession(key, value) || null,
        ...(queued(key, value) ? { queued: true } : {}),
      });
    }
  }
  return renders;
}

/** Total tracked renders in flight in this process. */
function countActiveRenders() {
  let total = 0;
  for (const { map } of kinds.values()) total += map.size;
  return total;
}

export const admittedRenderMap = (kind, options) => trackedRenderMap(kind, { ...options, admission: maintenance });

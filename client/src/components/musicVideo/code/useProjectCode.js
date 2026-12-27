/** The code files kept with a Music Video and the renders made from them, current through their events, and changing the files. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSocketEvent } from '../../../hooks/useSocketEvent.js';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { deleteMusicVideoShotCode, listMusicVideoShotCode, uploadMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { SHOT_CODE_LIMITS, isShotCodePath, shotCodeRefCovers } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import toast from '../../ui/Toast';
import { setCodeDraft, useCodeLocation } from './codeDrafts.js';

const EVENTS = ['music-video:shot-code'];

/**
 * `files` is null until the list has been read; `truncated` says that the folder holds more than are listed.
 * `jobs` are the shots drawn from their code since PortOS started, oldest first, and `hearJob(job)` adds what a reply
 * said of one. `changed` names the versions whose code changed after their clip was drawn, by shot.
 * `add(picked, pathOf)` uploads in turn and resolves to the paths that were stored. When the project already
 * has some of them it first asks through `asking` (`{ paths, answer(replace) }`), and without a yes those stay
 * as they are. `remove(path)` deletes a file, or a folder ending in `/`, and resolves to whether it did.
 * `openPath` is the one file open in this view.
 */
export default function useProjectCode(projectId, { enabled = true } = {}) {
  const active = enabled && !!projectId;
  // What is heard of a render after the list was asked for is newer than the list.
  const heard = useRef(0);
  const [news, setNews] = useState(() => new Map()); // job id → { job, at }
  const hearJob = useCallback((job) => {
    heard.current += 1;
    const at = heard.current;
    setNews((known) => new Map(known).set(job.id, { job, at }));
  }, []);
  useSocketEvent('music-video:shot-code-render', (payload) => { if (payload?.projectId === projectId) hearJob(payload.job); }, { enabled: active });
  const { data, error, refetch } = useSocketResource(
    async ({ signal }) => {
      const asked = heard.current;
      return { ...await listMusicVideoShotCode(projectId, { silent: true, signal }), asked };
    },
    { events: EVENTS, resourceKey: projectId, matchesEvent: (payload) => payload?.projectId === projectId, enabled: active, coalesceMs: 250 },
  );
  const files = data?.files || null;
  const newer = [...news.values()].filter(({ at }) => at > (data?.asked ?? 0)).map(({ job }) => job);
  const jobs = [...(data?.jobs || []).filter(({ id }) => !newer.some((job) => job.id === id)), ...newer].sort((a, b) => (a.queuedAt < b.queuedAt ? -1 : 1));
  const [adding, setAdding] = useState(null); // { done, total } while files upload
  const [asking, setAsking] = useState(null);
  const [openPath, setOpenPath] = useState(null);
  const [openLine, setOpenLine] = useState(null); // { path, line, seq }
  const location = useCodeLocation(active ? projectId : null);
  const handledLocationSeq = useRef(0);

  useEffect(() => {
    if (!active || !location || location.seq === handledLocationSeq.current) return;
    if (!files?.some((file) => file.path === location.path)) return;
    handledLocationSeq.current = location.seq;
    setOpenPath(location.path);
    setOpenLine(location.line ? { path: location.path, line: location.line, seq: location.seq } : null);
  }, [active, location, files]);

  const add = async (picked, pathOf) => {
    const entries = [...picked].map((file) => ({ file, path: pathOf(file) }));
    // Most Macs and Windows take two names that differ only in case for the same file. It keeps the name it has.
    const there = new Map(files.map((file) => [file.path.toLowerCase(), file]));
    const allowed = entries.filter(({ path }) => isShotCodePath(path)).map(({ file, path }) => {
      const old = there.get(path.toLowerCase());
      return { file, path: old?.path || path, baseRevision: old?.revision || null };
    });
    const taken = allowed.filter((entry) => entry.baseRevision);
    if (files.length + allowed.length - taken.length > SHOT_CODE_LIMITS.files) {
      toast.error(`Nothing was added: a project can keep ${formatCount(SHOT_CODE_LIMITS.files)} code files. It has ${formatCount(files.length)}, and you picked ${formatCount(allowed.length - taken.length)} new ones.`);
      return [];
    }
    const replace = taken.length > 0 && await new Promise((resolve) => {
      setAsking({ paths: taken.map(({ path }) => path), answer: (yes) => { setAsking(null); resolve(yes); } });
    });
    const wanted = replace ? allowed : allowed.filter((entry) => !entry.baseRevision);
    const added = [];
    let failure = null;
    for (const entry of wanted) {
      setAdding({ done: added.length, total: wanted.length });
      try {
        await uploadMusicVideoShotCodeFile(projectId, entry, { silent: true });
        added.push(entry.path);
      } catch (err) {
        failure = `Could not add ${entry.path}: ${err?.message || 'the upload failed'}`;
        break;
      }
    }
    setAdding(null);
    void refetch();
    const refused = entries.length - allowed.length;
    const leftOut = refused ? ` ${formatCount(refused)} left out: hidden files, caches or names a file cannot have on every machine.` : '';
    if (failure) toast.error(`${failure}.${added.length ? ` ${formatCount(added.length)} of ${formatCount(wanted.length)} are in.` : ''}`);
    else if (added.length) toast.success(`Added ${pluralize(added.length, 'file', undefined, formatCount)}.${leftOut}`);
    else if (refused) toast.error(`Nothing was added.${leftOut}`);
    return added;
  };

  const remove = async (path) => {
    try {
      const { keptUnlisted } = await deleteMusicVideoShotCode(projectId, path, { silent: true });
      if (keptUnlisted) toast.info(`Hidden files or caches remain in the project's local code folder (${path}).`);
      for (const file of files) if (shotCodeRefCovers(path, file.path)) setCodeDraft(projectId, file.path, null);
      await refetch();
      return true;
    } catch (err) {
      toast.error(err?.message || `Could not delete ${path}`);
      return false;
    }
  };

  return {
    projectId, files, truncated: !!data?.truncated, jobs, changed: data?.changed || {}, execution: data?.execution || null,
    hearJob, error, refetch, adding, asking, add, remove, openPath, setOpenPath, openLine,
  };
}

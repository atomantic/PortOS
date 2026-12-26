/** The code files kept with a Music Video: the list, current through `music-video:shot-code`, and adding files to it. */

import { useState } from 'react';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { listMusicVideoShotCode, uploadMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { SHOT_CODE_LIMITS, isShotCodePath } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import toast from '../../ui/Toast';

const EVENTS = ['music-video:shot-code'];

/**
 * `files` is null until the list has been read; `truncated` says that the folder holds more than are listed.
 * `add(picked, pathOf)` uploads in turn and resolves to the paths that were stored. When the project already
 * has some of them it first asks through `asking` (`{ paths, answer(replace) }`), and without a yes those stay
 * as they are. `openPath` is the one file open in this view.
 */
export default function useProjectCode(projectId, { enabled = true } = {}) {
  const { data, error, refetch } = useSocketResource(
    ({ signal }) => listMusicVideoShotCode(projectId, { silent: true, signal }),
    { events: EVENTS, resourceKey: projectId, matchesEvent: (payload) => payload?.projectId === projectId, enabled: enabled && !!projectId, coalesceMs: 250 },
  );
  const files = data?.files || null;
  const [adding, setAdding] = useState(null); // { done, total } while files upload
  const [asking, setAsking] = useState(null);
  const [openPath, setOpenPath] = useState(null);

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

  return { projectId, files, truncated: !!data?.truncated, error, refetch, adding, asking, add, openPath, setOpenPath };
}

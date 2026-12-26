/** The code files kept with a Music Video: the list, current through `music-video:shot-code`, and adding files to it. */

import { useState } from 'react';
import { useSocketResource } from '../../../hooks/useSocketResource.js';
import { listMusicVideoShotCode, uploadMusicVideoShotCodeFile } from '../../../services/apiMusicVideo.js';
import { isShotCodePath } from '../../../../../server/lib/musicVideo/musicVideoShotCode.js';
import { formatCount } from '../../../lib/formatters.js';
import { pluralize } from '../../../lib/textUtils.js';
import toast from '../../ui/Toast';

const EVENTS = ['music-video:shot-code'];

/**
 * `files` is null until the list has been read. `add(picked, pathOf)` uploads in turn and resolves to the
 * paths that were stored. `openPath` is the one file open in this view.
 */
export default function useProjectCode(projectId, { enabled = true } = {}) {
  const { data, error, refetch } = useSocketResource(
    ({ signal }) => listMusicVideoShotCode(projectId, { silent: true, signal }).then((answer) => answer.files),
    { events: EVENTS, resourceKey: projectId, matchesEvent: (payload) => payload?.projectId === projectId, enabled: enabled && !!projectId, coalesceMs: 250 },
  );
  const [adding, setAdding] = useState(null); // { done, total } while files upload
  const [openPath, setOpenPath] = useState(null);

  const add = async (picked, pathOf) => {
    const entries = [...picked].map((file) => ({ file, path: pathOf(file) }));
    const kept = entries.filter(({ path }) => isShotCodePath(path));
    const added = [];
    let failure = null;
    for (const { file, path } of kept) {
      setAdding({ done: added.length, total: kept.length });
      try {
        await uploadMusicVideoShotCodeFile(projectId, path, file, { silent: true });
        added.push(path);
      } catch (err) {
        failure = `Could not add ${path}: ${err?.message || 'the upload failed'}`;
        break;
      }
    }
    setAdding(null);
    void refetch();
    const left = entries.length - kept.length;
    const leftOut = left ? ` ${formatCount(left)} left out: hidden files, caches or names a file cannot have on every machine.` : '';
    if (failure) toast.error(`${failure}.${added.length ? ` ${formatCount(added.length)} of ${formatCount(kept.length)} are in.` : ''}`);
    else if (added.length) toast.success(`Added ${pluralize(added.length, 'file', undefined, formatCount)}.${leftOut}`);
    else if (left) toast.error(`Nothing was added.${leftOut}`);
    return added;
  };

  return { projectId, files: data, error, refetch, adding, add, openPath, setOpenPath };
}

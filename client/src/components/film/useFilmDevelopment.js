/**
 * A Film work's Development library: maps, plans, references, comparison
 * clips and offline viewers kept beside the screenplay.
 *
 * Reads once and re-reads on the `writers-room:film-development` event for this
 * work (another tab, an agent's import). Own mutations apply the library the
 * server returns. Returns `{ library, artifacts, loading, error, busy, upload,
 * update, restore, addNote, resolveNote, review, remove, refetch }`; each
 * action resolves with the server response, or null after toasting a failure.
 */

import { useState } from 'react';
import toast from '../ui/Toast';
import { useSocketResource } from '../../hooks/useSocketResource';
import {
  addFilmDevelopmentNote,
  deleteFilmDevelopmentFile,
  getFilmDevelopment,
  resolveFilmDevelopmentNote,
  restoreFilmDevelopmentVersion,
  reviewFilmDevelopmentFile,
  updateFilmDevelopmentFile,
  uploadFilmDevelopmentFile,
} from '../../services/apiFilmDevelopment.js';

const EVENTS = ['writers-room:film-development'];

export default function useFilmDevelopment({ workId }) {
  const [busy, setBusy] = useState(false);
  const { data, error, loading, refetch, updateData } = useSocketResource(
    ({ signal }) => getFilmDevelopment(workId, { signal, silent: true }),
    { events: EVENTS, resourceKey: workId, matchesEvent: (payload) => payload?.workId === workId },
  );

  const call = (requestFn, success) => {
    setBusy(true);
    return requestFn()
      .then((res) => {
        if (res?.library) updateData(res.library);
        if (success) toast.success(typeof success === 'function' ? success(res) : success);
        return res;
      })
      .catch((err) => { toast.error(err?.message || 'Development library request failed'); return null; })
      .finally(() => setBusy(false));
  };

  return {
    library: data,
    artifacts: data?.devArtifacts || [],
    loading: loading && !data,
    error,
    busy,
    refetch,
    upload: (file, fields) => call(() => uploadFilmDevelopmentFile(workId, file, fields, { silent: true }),
      (res) => `Saved ${res?.artifact?.title || 'file'} v${res?.artifact?.version || 1}`),
    update: (artifactId, body) => call(() => updateFilmDevelopmentFile(workId, artifactId, body, { silent: true })),
    restore: (artifactId, version) => call(() => restoreFilmDevelopmentVersion(workId, artifactId, version, { silent: true }),
      (res) => `v${version} is current again as v${res?.artifact?.version}`),
    addNote: (artifactId, body) => call(() => addFilmDevelopmentNote(workId, artifactId, body, { silent: true })),
    resolveNote: (artifactId, noteId, resolved) => call(() => resolveFilmDevelopmentNote(workId, artifactId, noteId, resolved, { silent: true })),
    review: (artifactId, body) => call(() => reviewFilmDevelopmentFile(workId, artifactId, body, { silent: true }),
      body.status === 'approved' ? 'Approved' : 'Changes requested'),
    remove: (artifactId) => call(() => deleteFilmDevelopmentFile(workId, artifactId, { silent: true }), 'File removed'),
  };
}

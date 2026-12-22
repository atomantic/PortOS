/**
 * A Film work's Development library: maps, plans, references, comparison
 * clips and offline viewers kept beside the screenplay.
 *
 * Load counts and saved studies independently of the browser's filters.
 * A deep link fetches one complete record even if it is off the loaded page.
 */

import { useState } from 'react';
import { useSearchParams } from '../../lib/router/index.js';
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
  const [params] = useSearchParams();
  const openId = params.get('dev');
  const detail = useSocketResource(
    ({ signal }) => getFilmDevelopment(workId, { query: { view: 'detail', artifactId: openId }, signal, silent: true }),
    { events: EVENTS, enabled: !!openId, resourceKey: workId + '/' + openId,
      matchesEvent: payload => payload?.workId === workId && (!payload.artifactId || payload.artifactId === openId) },
  );
  const { data, error, loading, refetch, updateData } = useSocketResource(
    ({ signal }) => getFilmDevelopment(workId, { query: { view: 'summary' }, signal, silent: true }),
    { events: EVENTS, resourceKey: workId, matchesEvent: (payload) => payload?.workId === workId },
  );

  const call = (requestFn, success) => {
    setBusy(true);
    return requestFn()
      .then((res) => {
        if (res?.library) updateData(res.library);
        if (openId && res?.artifact?.id === openId) detail.updateData({ artifact: res.artifact });
        if (success) toast.success(typeof success === 'function' ? success(res) : success);
        return res;
      })
      .catch((err) => { toast.error(err?.message || 'Development library request failed'); return null; })
      .finally(() => setBusy(false));
  };

  return {
    library: data,
    studies: data?.studies || [],
    count: data?.stats?.total ?? null,
    detail,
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
    recover: (artifactId) => call(() => updateFilmDevelopmentFile(workId, artifactId, { deleted: false }, { silent: true }), 'Artifact restored'),
    remove: (artifactId) => call(() => deleteFilmDevelopmentFile(workId, artifactId, { silent: true }), 'File removed'),
  };
}

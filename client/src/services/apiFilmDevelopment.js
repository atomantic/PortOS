/**
 * Film Development library API: a Writers Room work's maps, plans, references,
 * comparison clips and offline viewers.
 *
 * Browser mutations request the summary and the changed record. API callers
 * without a view still receive the full library.
 */

import { request } from './apiCore.js';

const enc = encodeURIComponent;
const root = (workId) => `/writers-room/works/${enc(workId)}/development`;
const fileRoot = (workId, artifactId) => `${root(workId)}/${enc(artifactId)}`;

export const getFilmDevelopment = (workId, { query, ...options } = {}) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query || {})) if (value) params.set(key, value);
  return request(`${root(workId)}${params.size ? `?${params}` : ''}`, options);
};

// The served file (sandboxed HTML, image-only SVG, Markdown as text, media). `version` null = current.
export const filmDevelopmentFileUrl = (workId, artifactId, version = null, { download = false, size = null } = {}) => {
  const params = new URLSearchParams();
  if (version) params.set('version', String(version));
  if (download) params.set('download', '1');
  if (size) params.set('size', size);
  return `/api${fileRoot(workId, artifactId)}/file${params.size ? `?${params}` : ''}`;
};

// `fields`: { kind, title?, draftId?, shotIds? } for a new file, or { artifactId } for a new version.
export const uploadFilmDevelopmentFile = (workId, file, fields = {}, options = {}) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value == null || value === '') continue;
    body.append(key, Array.isArray(value) ? JSON.stringify(value) : value);
  }
  body.append('file', file, file.name || 'development');
  return request(`${root(workId)}?view=summary`, { method: 'POST', body, ...options });
};

// Body: { title?, draftId? (null clears), shotIds? ([] clears) }.
export const updateFilmDevelopmentFile = (workId, artifactId, body, options = {}) =>
  request(`${fileRoot(workId, artifactId)}?view=summary`, { method: 'PATCH', body: JSON.stringify(body), ...options });

export const restoreFilmDevelopmentVersion = (workId, artifactId, version, options = {}) =>
  request(`${fileRoot(workId, artifactId)}/restore?view=summary`, { method: 'POST', body: JSON.stringify({ version }), ...options });

// Body: { text, target?, version? }.
export const addFilmDevelopmentNote = (workId, artifactId, body, options = {}) =>
  request(`${fileRoot(workId, artifactId)}/notes?view=summary`, { method: 'POST', body: JSON.stringify(body), ...options });

export const resolveFilmDevelopmentNote = (workId, artifactId, noteId, resolved, options = {}) =>
  request(`${fileRoot(workId, artifactId)}/notes/${enc(noteId)}?view=summary`, { method: 'PATCH', body: JSON.stringify({ resolved }), ...options });

// Body: { status: 'approved' | 'changes-requested' | 'pending', note?, version? }.
export const reviewFilmDevelopmentFile = (workId, artifactId, body, options = {}) =>
  request(`${fileRoot(workId, artifactId)}/review?view=summary`, { method: 'POST', body: JSON.stringify(body), ...options });

export const deleteFilmDevelopmentFile = (workId, artifactId, options = {}) =>
  request(`${fileRoot(workId, artifactId)}?view=summary`, { method: 'DELETE', ...options });

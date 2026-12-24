/**
 * Notes vault.
 */

import { request } from './apiCore.js';

// Notes - Vault Management
export const getNotesVaults = (options) => request('/notes/vaults', options);
export const detectNotesVaults = (options) => request('/notes/detect', options);
export const addNotesVault = (data, options = {}) => request('/notes/vaults', {
  method: 'POST',
  body: JSON.stringify(data),
  ...options
});

// Notes - Scanning & Reading
export const scanNotesVault = (id, { folder, limit, offset, ...requestOptions } = {}) => {
  const params = new URLSearchParams();
  if (folder) params.set('folder', folder);
  if (limit) params.set('limit', limit);
  if (offset) params.set('offset', offset);
  return request(`/notes/vaults/${encodeURIComponent(id)}/scan?${params}`, requestOptions);
};

export const getNote = (vaultId, path, options) =>
  request(`/notes/vaults/${encodeURIComponent(vaultId)}/note?${new URLSearchParams({ path })}`, options);

export const createNote = (vaultId, path, content = '', options = {}) => request(`/notes/vaults/${encodeURIComponent(vaultId)}/note`, {
  method: 'POST',
  body: JSON.stringify({ path, content }),
  ...options
});

// `force` bypasses the server's iCloud dataless screen (#3717). Only ever pass
// it from an explicit user click on the "Save anyway" override — never as an
// automatic retry. `ifMatch` is the `contentHash` of the note as it was opened: the
// server answers 409 `NOTE_CHANGED` and writes nothing when the file changed since.
export const updateNote = (vaultId, path, content, { force = false, ifMatch, ...options } = {}) =>
  request(`/notes/vaults/${encodeURIComponent(vaultId)}/note?${new URLSearchParams({ path })}`, {
    method: 'PUT',
    body: JSON.stringify({ content, force, ifMatch }),
    ...options
  });

export const deleteNote = (vaultId, path, options = {}) =>
  request(`/notes/vaults/${encodeURIComponent(vaultId)}/note?${new URLSearchParams({ path })}`, { method: 'DELETE', ...options });

// Notes - Search & Discovery
export const searchNotes = (vaultId, q, limit, options = {}) => {
  const params = new URLSearchParams({ q });
  if (limit) params.set('limit', limit);
  return request(`/notes/vaults/${encodeURIComponent(vaultId)}/search?${params}`, options);
};

export const getNotesVaultTags = (vaultId, { tag, ...options } = {}) => {
  const query = tag ? `?${new URLSearchParams({ tag })}` : '';
  return request(`/notes/vaults/${encodeURIComponent(vaultId)}/tags${query}`, options);
};
export const getNotesVaultFolders = (vaultId, options) => request(`/notes/vaults/${encodeURIComponent(vaultId)}/folders`, options);
export const getNotesVaultGraph = (vaultId, options) => request(`/notes/vaults/${encodeURIComponent(vaultId)}/graph`, options);

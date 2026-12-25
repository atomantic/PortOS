/** API client for importing an Apple Photos album from the Mac PortOS runs on into a media collection. */

import { request } from './apiCore.js';

// `{ supported, run }`: whether this install runs on a Mac, and the active or last import.
export const getApplePhotosStatus = (options = {}) => request('/media/apple-photos', options);
// Opens Photos on the Mac. The first call waits while macOS asks for permission there.
export const listApplePhotosAlbums = (options = {}) => request('/media/apple-photos/albums', options);
export const importApplePhotosAlbum = (albumId, options = {}) => request('/media/apple-photos/import', {
  method: 'POST',
  body: JSON.stringify({ albumId }),
  ...options,
});
export const cancelApplePhotosImport = (runId, options = {}) => request('/media/apple-photos/cancel', {
  method: 'POST',
  body: JSON.stringify({ runId }),
  ...options,
});

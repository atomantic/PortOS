/**
 * Concept Explorer (Create → Explorer): the board of starting points, the tree an image belongs to, variation writing and option rounds.
 *
 * `options` is forwarded to the request helper so callers that own their error
 * UI can pass `{ silent: true }`. Paths stay literal template strings so the
 * client↔server route-parity scan can resolve every call site.
 */

import { request } from './apiCore.js';

const json = (body) => ({ method: 'POST', body: JSON.stringify(body ?? {}) });

export const listExploreBoard = ({ limit = 60, offset = 0 } = {}, options) =>
  request(`/explorer/board?${new URLSearchParams({ limit, offset })}`, options);

export const getExploreTree = (filename, options) =>
  request(`/explorer/tree/${encodeURIComponent(filename)}`, options);

export const writeExploreVariations = (body, options) =>
  request('/explorer/variations', { ...json(body), ...options });

export const previewExploreRound = (body, options) =>
  request('/explorer/rounds/compose', { ...json(body), ...options });

export const startExploreRound = (body, options) =>
  request('/explorer/rounds', { ...json(body), ...options });

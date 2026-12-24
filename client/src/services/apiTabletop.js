/**
 * Tabletop (board game) studio API — game CRUD, component and rulebook curation, the rules spec, component art renders and the AI writer.
 */

import { request, rawFetch } from './apiCore.js';
import { fetchExportDownload } from './apiDownload.js';

// `options` is forwarded to the request helper so callers that own their own
// error UI can pass `{ silent: true }`. Paths stay literal template strings so
// the client↔server route-parity scan can resolve every call site.

const json = (method, body) => ({ method, body: JSON.stringify(body ?? {}) });

// Returns projected summary cards (`{ id, name, format, pitch, createdAt, updatedAt, completion }`),
// omitting `components`, `rulebook`, `rules`, and `writerHistory`; use `getTabletopGame(id)` for full records.
export const listTabletopGames = (options) => request('/tabletop', options);

export const getTabletopGame = (id, options) => request(`/tabletop/${encodeURIComponent(id)}`, options);

export const createTabletopGame = (data, options) => request('/tabletop', { ...json('POST', data), ...options });

export const updateTabletopGame = (id, patch, options) =>
  request(`/tabletop/${encodeURIComponent(id)}`, { ...json('PATCH', patch), ...options });

export const deleteTabletopGame = (id, options) =>
  request(`/tabletop/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

// `components` is an array of create inputs; returns the updated game.
export const addTabletopComponents = (id, components, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/components`, { ...json('POST', { components }), ...options });

export const updateTabletopComponent = (id, componentId, patch, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/components/${encodeURIComponent(componentId)}`, { ...json('PATCH', patch), ...options });

export const deleteTabletopComponent = (id, componentId, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/components/${encodeURIComponent(componentId)}`, { method: 'DELETE', ...options });

export const addTabletopSections = (id, sections, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/rulebook`, { ...json('POST', { sections }), ...options });

export const updateTabletopSection = (id, sectionId, patch, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/rulebook/${encodeURIComponent(sectionId)}`, { ...json('PATCH', patch), ...options });

export const deleteTabletopSection = (id, sectionId, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/rulebook/${encodeURIComponent(sectionId)}`, { method: 'DELETE', ...options });

// `rules` is a full rules spec or null; returns the updated game.
export const setTabletopRules = (id, rules, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/rules`, { ...json('PUT', { rules }), ...options });

// `{ componentIds?, onlyMissing?, mode?, model? }` → `{ mode, jobs: [{ componentId, jobId }], skipped }`.
export const renderTabletopComponents = (id, body = {}, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/render`, { ...json('POST', body), ...options });

// `{ target, kind?, request, providerId?, model?, effort? }` → `{ sentPrompt, promptAdditions }`.
export const previewTabletopWriter = (id, body, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/write/preview`, { ...json('POST', body), ...options });

// Same body → `{ components? | sections? | rules + issues?, sentPrompt, promptAdditions, llm }` (proposals only).
export const runTabletopWriter = (id, body, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/write`, { ...json('POST', body), ...options });

// Seed cards from a Decks record (`{ deckId, approvedOnly? }`) or a standard
// roster (`{ roster: 'playing' | 'tarot' }`) → `{ game, added, updated, source }`.
export const importTabletopDeck = (id, body, options) =>
  request(`/tabletop/${encodeURIComponent(id)}/import-deck`, { ...json('POST', body), ...options });

// Print-ready PDF; `query` is the print settings as query parameters.
export const downloadTabletopPrintPdf = (id, query) =>
  fetchExportDownload(rawFetch(`/tabletop/${encodeURIComponent(id)}/print.pdf?${new URLSearchParams(query)}`), 'print.pdf');

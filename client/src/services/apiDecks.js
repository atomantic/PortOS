/**
 * Decks (playing-card / tarot designer) — deck + card CRUD, sample-design style analysis, universe
 * casting + prompt generation (plus its SSE progress URL), single/batch card renders.
 */

import { fetchExportDownload } from './apiDownload.js';
import { request, rawFetch } from './apiCore.js';

// Decks — playing-card / tarot deck designer (Create → Decks). Decks are
// db-primary and machine-local; card images live in the shared gallery.
// `options` is forwarded to the request helper so callers that own their own
// error UI can pass `{ silent: true }`. Paths stay literal template strings so
// the client↔server route-parity scan can resolve every call site.

const json = (method, body) => ({ method, body: JSON.stringify(body ?? {}) });

export const listDecks = (options) => request('/decks', options);

export const listDeckSummaries = (options) => request('/decks?view=summary', options);

export const listDeckNames = (options) => request('/decks/names', options);

export const getDeck = (id, options) => request(`/decks/${encodeURIComponent(id)}`, options);

export const createDeck = (data, options) => request('/decks', { ...json('POST', data), ...options });

export const updateDeck = (id, patch, options) =>
  request(`/decks/${encodeURIComponent(id)}`, { ...json('PATCH', patch), ...options });

export const deleteDeck = (id, options) =>
  request(`/decks/${encodeURIComponent(id)}`, { method: 'DELETE', ...options });

export const updateDeckCard = (id, cardId, patch, options) =>
  request(`/decks/${encodeURIComponent(id)}/cards/${encodeURIComponent(cardId)}`, { ...json('PATCH', patch), ...options });

// Stateless: returns `{ sample, proposed, diff, rationale, llm }` for review.
export const analyzeDeckSample = (id, { image, title, providerId, model, effort } = {}, options) =>
  request(`/decks/${encodeURIComponent(id)}/analyze-sample`, {
    ...json('POST', { image, title, providerId, model, effort }), ...options,
  });

// Persist a reviewed sample; `adopt` applies the proposed style guide too.
export const addDeckSample = (id, { sample, adopt } = {}, options) =>
  request(`/decks/${encodeURIComponent(id)}/samples`, { ...json('POST', { sample, adopt }), ...options });

export const removeDeckSample = (id, sampleId, options) =>
  request(`/decks/${encodeURIComponent(id)}/samples/${encodeURIComponent(sampleId)}`, { method: 'DELETE', ...options });

// Casting (universe-linked decks) + prompt writing. Returns
// `{ deck, written, requested, cast, llm }`.
export const generateDeckPrompts = (id, body = {}, options) =>
  request(`/decks/${encodeURIComponent(id)}/generate-prompts`, { ...json('POST', body), ...options });

// SSE progress stream for the generate call above. Attaching OPENS the
// channel server-side, so the caller can subscribe before (or alongside) the
// POST without racing it. Path only — feed it to `useSseProgress`.
export const deckPromptsProgressUrl = (id) =>
  `/api/decks/${encodeURIComponent(id)}/generate-prompts/progress`;

// The active prompt-writing run, `{ run: { runId, status } | null }`; lets a reloaded page
// reattach to a run it did not start.
export const getDeckPromptStatus = (id, options) =>
  request(`/decks/${encodeURIComponent(id)}/generate-prompts/status`, options);

// Stop the active prompt-writing run (pass its `runId` to target that run). Prompts
// already written stay on the deck.
export const cancelDeckPrompts = (id, runId, options) =>
  request(`/decks/${encodeURIComponent(id)}/generate-prompts/cancel`, { ...json('POST', runId ? { runId } : {}), ...options });

// Batch render — `{ cardIds?, onlyMissing?, mode?, model?, seed? }` →
// `{ mode, jobs: [{ cardId, key, jobId }], skipped }`.
export const renderDeckCards = (id, body = {}, options) =>
  request(`/decks/${encodeURIComponent(id)}/render`, { ...json('POST', body), ...options });

export const renderDeckCard = (id, cardId, body = {}, options) =>
  request(`/decks/${encodeURIComponent(id)}/cards/${encodeURIComponent(cardId)}/render`, { ...json('POST', body), ...options });

// Print-ready PDF of the deck; `query` is the print settings as query parameters.
export const downloadDeckPrintPdf = (id, query) =>
  fetchExportDownload(rawFetch(`/decks/${encodeURIComponent(id)}/print.pdf?${new URLSearchParams(query)}`), 'deck-print.pdf');

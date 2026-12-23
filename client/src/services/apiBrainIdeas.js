/** API client for Brain ideas and the projects made from them: ideas to start from, and proposed idea-to-project matches. */

import { request } from './apiCore.js';

// Resolves `{ matches: [{ ideaId, ideaTitle, target, project: { kind, id, name, url }, reason }] }`: at most one
// proposal per open, undeveloped idea. Confirm one with `developIdea(source, target, { targetId: project.id })`.
export const getIdeaMatches = (options) => request('/brain/idea-matches', options);

// "Not this": the server remembers it on the idea, for this project and its other versions.
export const refuseIdeaMatch = (ideaId, projectId, options) =>
  request('/brain/idea-matches/refuse', { method: 'POST', body: JSON.stringify({ ideaId, projectId }), ...options });

// Resolves `{ ideas: [{ source: { kind, id }, title, text, excerpt, createdAt }] }` over open Brain ideas and Catalog
// ideas: today's three, or with `q` a search. `developIdea(source, target)` makes one into a project.
export const getIdeaSuggestions = (query = {}, options) => request(`/brain/idea-suggestions?${new URLSearchParams(query)}`, options);

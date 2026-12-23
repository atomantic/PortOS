/** API client for Brain ideas and the projects made from them: ideas to start from, and proposed idea-to-project matches. */

import { request } from './apiCore.js';

// Resolves `{ matches: [{ ideaId, ideaTitle, target, project: { kind, id, name, url }, reason }] }`: at most one
// proposal per open, undeveloped idea. Answer one like the daily question: `match:<ideaId>:<target>:<project.id>`.
export const getIdeaMatches = (options) => request('/brain/idea-matches', options);

// Resolves `{ ideas: [{ source: { kind, id }, title, text, excerpt, createdAt }] }` over open Brain ideas and Catalog
// ideas: today's three, or with `q` a search. `developIdea(source, target)` makes one into a project.
export const getIdeaSuggestions = (query = {}, options) => request(`/brain/idea-suggestions?${new URLSearchParams(query)}`, options);

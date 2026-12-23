/**
 * An idea's own text as one string, in the order the author wrote it: one-liner or summary first, then notes.
 * The seed for a project made from the idea, for Brain ideas and Catalog `idea` ingredients.
 */

const joinParts = (...parts) => parts.filter((part) => typeof part === 'string' && part.trim()).join('\n\n');

export const brainIdeaText = (idea) => joinParts(idea.oneLiner, idea.notes);

export const catalogIdeaText = ({ payload }) => joinParts(payload?.summary ?? payload?.description, payload?.notes);

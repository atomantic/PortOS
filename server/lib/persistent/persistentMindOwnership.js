/**
 * Pure ownership constants and predicates identifying memories owned by the
 * Persistent Mind, shared between server guards and client read-only UI.
 */

export const PERSISTENT_MIND_ID = 'cos-persistent-mind';

export const PERSISTENT_MIND_CHOSEN_NAME_TAG = 'mind:chosen-name';

// Use the existing durable tags column in both memory backends. No new store,
// record format, or federation payload is needed for this machine-local policy.
export const PERSISTENT_MIND_MEMORY_PROTECTION_TAGS = Object.freeze({
  'core-identity': 'mind:core-identity',
  important: 'mind:important',
});

// The one current note the mind leaves its next wake. Only the continuation
// writer may apply this tag; every other tag path strips it, so a memory
// candidate, panel edit, or promotion cannot pose as the note.
export const PERSISTENT_MIND_CONTINUATION_TAG = 'mind:continuation-note';

export const PERSISTENT_MIND_PRIVATE_TAGS = Object.freeze([
  PERSISTENT_MIND_CHOSEN_NAME_TAG,
  PERSISTENT_MIND_CONTINUATION_TAG,
  ...Object.values(PERSISTENT_MIND_MEMORY_PROTECTION_TAGS),
]);

export const hasPrivateMindMemoryTag = (memory) => Array.isArray(memory?.tags)
  && memory.tags.some((tag) => PERSISTENT_MIND_PRIVATE_TAGS.includes(tag));

export const isPersistentMindPrivateMemory = (memory) => Boolean(memory)
  && (memory.sourceAgentId === PERSISTENT_MIND_ID || hasPrivateMindMemoryTag(memory));

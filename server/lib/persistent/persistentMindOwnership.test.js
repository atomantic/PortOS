import { describe, expect, it } from 'vitest';
import {
  PERSISTENT_MIND_ID,
  PERSISTENT_MIND_CHOSEN_NAME_TAG,
  PERSISTENT_MIND_MEMORY_PROTECTION_TAGS,
  PERSISTENT_MIND_CONTINUATION_TAG,
  PERSISTENT_MIND_PRIVATE_TAGS,
  hasPrivateMindMemoryTag,
  isPersistentMindPrivateMemory,
} from './persistentMindOwnership.js';
import * as mindMemory from './persistentMindMemory.js';
import * as chosenName from './persistentMindChosenName.js';

describe('persistentMindOwnership', () => {
  it('shares a single source of truth with persistentMindMemory and persistentMindChosenName', () => {
    expect(mindMemory.PERSISTENT_MIND_ID).toBe(PERSISTENT_MIND_ID);
    expect(mindMemory.PERSISTENT_MIND_MEMORY_PROTECTION_TAGS).toBe(PERSISTENT_MIND_MEMORY_PROTECTION_TAGS);
    expect(mindMemory.PERSISTENT_MIND_CONTINUATION_TAG).toBe(PERSISTENT_MIND_CONTINUATION_TAG);
    expect(mindMemory.PERSISTENT_MIND_PRIVATE_TAGS).toBe(PERSISTENT_MIND_PRIVATE_TAGS);
    expect(mindMemory.hasPrivateMindMemoryTag).toBe(hasPrivateMindMemoryTag);
    expect(mindMemory.isPersistentMindPrivateMemory).toBe(isPersistentMindPrivateMemory);
    expect(chosenName.PERSISTENT_MIND_CHOSEN_NAME_TAG).toBe(PERSISTENT_MIND_CHOSEN_NAME_TAG);
  });

  it('detects Mind-owned memories by sourceAgentId or private Mind tags and handles nullish inputs', () => {
    expect(isPersistentMindPrivateMemory(null)).toBe(false);
    expect(isPersistentMindPrivateMemory(undefined)).toBe(false);
    expect(isPersistentMindPrivateMemory({ sourceAgentId: 'other-agent', tags: ['preference'] })).toBe(false);
    expect(isPersistentMindPrivateMemory({ sourceAgentId: PERSISTENT_MIND_ID, tags: [] })).toBe(true);
    for (const tag of PERSISTENT_MIND_PRIVATE_TAGS) {
      expect(hasPrivateMindMemoryTag({ tags: [tag] })).toBe(true);
      expect(isPersistentMindPrivateMemory({ tags: [tag] })).toBe(true);
    }
  });
});

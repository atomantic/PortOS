import { describe, it, expect } from 'vitest';
import { MEMORY_RECORD_ADAPTERS, adapterFor, canCreate, withCommaList } from './memoryRecordApi.js';

describe('canCreate', () => {
  const valid = {
    people: { name: 'Ada' },
    projects: { name: 'P', nextAction: 'Do it' },
    ideas: { title: 'T', oneLiner: 'O' },
    admin: { title: 'T' },
    memories: { title: 'T' },
  };
  it.each(Object.keys(valid))('%s accepts its required fields and rejects each missing or blank one', (type) => {
    expect(canCreate(type, valid[type])).toBe(true);
    for (const field of Object.keys(valid[type])) {
      expect(canCreate(type, { ...valid[type], [field]: '   ' })).toBe(false);
      expect(canCreate(type, { ...valid[type], [field]: undefined })).toBe(false);
    }
  });
  it('rejects non-string values', () => {
    expect(canCreate('people', { name: 5 })).toBe(false);
  });
});

describe('preparePayload', () => {
  it('splits comma lists for people and memories, dropping the input key', () => {
    expect(MEMORY_RECORD_ADAPTERS.people.preparePayload({ name: 'A', followUpsInput: ' x, ,y ' }, 'update'))
      .toEqual({ name: 'A', followUps: ['x', 'y'] });
    expect(MEMORY_RECORD_ADAPTERS.memories.preparePayload({ title: 'T', tagInput: 'a,b' }, 'create'))
      .toEqual({ title: 'T', tags: ['a', 'b'] });
  });
  it('leaves list fields alone when no typed text exists', () => {
    expect(withCommaList({ name: 'A', followUps: ['k'] }, 'followUpsInput', 'followUps'))
      .toEqual({ name: 'A', followUps: ['k'] });
  });
  it('defaults status on create only for projects and admin', () => {
    expect(MEMORY_RECORD_ADAPTERS.projects.preparePayload({ name: 'P' }, 'create').status).toBe('active');
    expect(MEMORY_RECORD_ADAPTERS.admin.preparePayload({ title: 'T' }, 'create').status).toBe('open');
    expect(MEMORY_RECORD_ADAPTERS.projects.preparePayload({ name: 'P' }, 'update')).toEqual({ name: 'P' });
    expect(MEMORY_RECORD_ADAPTERS.projects.preparePayload({ name: 'P', status: 'blocked' }, 'create').status).toBe('blocked');
    expect(MEMORY_RECORD_ADAPTERS.ideas.preparePayload({ title: 'T' }, 'create')).toEqual({ title: 'T' });
  });
});

describe('adapters', () => {
  it('only projects, ideas and admin can be marked done', () => {
    expect(Object.keys(MEMORY_RECORD_ADAPTERS).filter(t => MEMORY_RECORD_ADAPTERS[t].markDone).sort())
      .toEqual(['admin', 'ideas', 'projects']);
  });
  it('falls back to memories for unknown types', () => {
    expect(adapterFor('bogus')).toBe(MEMORY_RECORD_ADAPTERS.memories);
  });
});

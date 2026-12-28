import { afterEach, describe, expect, it, vi } from 'vitest';

const emitToOperators = vi.hoisted(() => vi.fn());
vi.mock('../socketIo.js', async (importOriginal) => ({ ...(await importOriginal()), emitToOperators }));

const { setupDomainBridges } = await import('./domainBridges.js');
const { emitRecordInvalidated, recordEvents } = await import('../sharing/recordEvents.js');
const { setupSimpleBridges, SIMPLE_BRIDGES } = await import('./simpleBridges.js');
const { writersRoomEvents } = await import('../writersRoomEvents.js');
const { socketEventContract } = await import('../../lib/socketEventContracts.js');

afterEach(() => emitToOperators.mockClear());

describe('writers-room:work-changed', () => {
  const contract = socketEventContract('writers-room:work-changed', 'server-to-client');

  it('bridges the server event unchanged to operators', () => {
    expect(SIMPLE_BRIDGES).toContainEqual({ emitter: writersRoomEvents, event: 'work-changed', channel: 'writers-room:work-changed' });
    setupSimpleBridges();
    const payload = { workId: 'wr-work-1', draftId: 'wr-draft-1', part: 'finishing' };
    writersRoomEvents.emit('work-changed', payload);
    expect(emitToOperators).toHaveBeenCalledWith('writers-room:work-changed', payload);
  });

  it('declares every part the writers emit and a draft that may be absent', () => {
    const { properties, required, additionalProperties } = contract.payloadSchema;
    expect(required).toEqual(['workId', 'draftId', 'part']);
    expect(additionalProperties).toBe(false);
    expect(properties.part.enum).toEqual(['body', 'soundtrack', 'finishing', 'previz', 'audioCue', 'meta', 'all', 'deleted', 'take-skipped', 'spend', 'repair-pins', 'analysis', 'ingredients']);
    expect(properties.draftId.type).toEqual(['string', 'null']);
  });
});

describe('a synced Writers Room work', () => {
  it('reaches pages as a full re-read, or a deletion for a tombstone', () => {
    setupDomainBridges({ broadcast: vi.fn() }, { invalidateMindVisibility: vi.fn() });
    emitRecordInvalidated('writersRoomWork', 'wr-work-1');
    emitRecordInvalidated('writersRoomWork', 'wr-work-2', { deleted: true });
    expect(emitToOperators).toHaveBeenCalledWith('writers-room:work-changed', { workId: 'wr-work-1', draftId: null, part: 'all' });
    expect(emitToOperators).toHaveBeenCalledWith('writers-room:work-changed', { workId: 'wr-work-2', draftId: null, part: 'deleted' });
    recordEvents.removeAllListeners('invalidated');
    recordEvents.removeAllListeners('updated');
    recordEvents.removeAllListeners('deleted');
  });
});

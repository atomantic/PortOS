import { afterEach, describe, expect, it, vi } from 'vitest';

const emitToOperators = vi.hoisted(() => vi.fn());
vi.mock('../socketIo.js', async (importOriginal) => ({ ...(await importOriginal()), emitToOperators }));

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
    expect(properties.part.enum).toEqual(['body', 'soundtrack', 'finishing', 'previz', 'meta', 'take-skipped']);
    expect(properties.draftId.type).toEqual(['string', 'null']);
  });
});

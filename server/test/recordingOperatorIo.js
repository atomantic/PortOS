import { expect, vi } from 'vitest';
import { OPERATOR_SOCKET_ROOM } from '../services/socketIo.js';

/** Record operator broadcasts and assert the targeted audience. */
export function recordingOperatorIo(emit = vi.fn()) {
  return {
    emit,
    to(room) {
      expect(room).toBe(OPERATOR_SOCKET_ROOM);
      return { emit };
    },
  };
}

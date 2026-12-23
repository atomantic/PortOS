import { describe, expect, it } from 'vitest';
import { normalizeError } from '../errorHandler.js';
import { unreachableError } from './daemonUnreachable.js';

describe('unreachableError', () => {
  it.each([
    [new TypeError('fetch failed'), 502, 'UPSTREAM_UNREACHABLE'],
    [new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 504, 'GATEWAY_TIMEOUT'],
  ])('answers with a readable message for %s', (cause, status, code) => {
    const wrapped = unreachableError(cause);
    const answer = normalizeError(wrapped);

    expect(wrapped).toMatchObject({ message: cause.message, unreachable: true });
    expect(answer).toMatchObject({ status, code });
    expect(answer.message).toMatch(/^A service PortOS called/);
  });

  it('leaves a caller cancel unclassified', () => {
    expect(normalizeError(unreachableError(new DOMException('cancelled', 'AbortError'))).status).toBe(500);
  });
});

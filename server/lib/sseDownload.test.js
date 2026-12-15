import { describe, expect, it, vi } from 'vitest';
import { openSseStream } from './sseDownload.js';

function makeResponse(state = {}) {
  return {
    writeHead: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
    destroyed: false,
    writableEnded: false,
    destroy() { this.destroyed = true; },
    ...state,
  };
}

describe('openSseStream', () => {
  it.each(['destroyed', 'writableEnded'])('skips writes and end when the response is %s', (flag) => {
    const res = makeResponse();
    const stream = openSseStream(res);
    res[flag] = true;
    stream.send({ ready: true });
    stream.writeFrame(': heartbeat\n\n');
    stream.safeEnd();
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it.each(['write', 'end'])('closes the response when %s throws synchronously', (method) => {
    const res = makeResponse({
      [method]: vi.fn(() => { throw new Error('Socket closed'); }),
    });
    const stream = openSseStream(res);
    expect(() => {
      stream.send({ ready: true });
      stream.safeEnd();
      stream.writeFrame(': heartbeat\n\n');
      stream.safeEnd();
    }).not.toThrow();
    expect(res[method]).toHaveBeenCalledTimes(1);
    expect(res.destroyed).toBe(true);
  });
});

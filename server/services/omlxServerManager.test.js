import { describe, expect, it, vi } from 'vitest';
import { probeOmlxEndpoint } from './omlxServerManager.js';

describe('oMLX managed readiness', () => {
  it('accepts a healthy loopback response from the exact PM2 PID', async () => {
    const request = vi.fn(async () => Response.json({ status: 'healthy', pid: 1234 }));
    await expect(probeOmlxEndpoint(1234, request)).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith('http://127.0.0.1:8003/health', expect.objectContaining({ redirect: 'error' }));
    await expect(probeOmlxEndpoint(4321, request)).resolves.toBe(false);
  });

  it('rejects wrong payloads, non-200 responses and unknown PIDs', async () => {
    await expect(probeOmlxEndpoint(1234, async () => new Response('not oMLX'))).resolves.toBe(false);
    await expect(probeOmlxEndpoint(1234, async () => Response.json({ status: 'healthy', pid: 1234 }, { status: 500 }))).resolves.toBe(false);
    const request = vi.fn();
    await expect(probeOmlxEndpoint(undefined, request)).resolves.toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
});

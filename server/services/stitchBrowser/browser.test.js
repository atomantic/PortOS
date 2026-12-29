import { expect, it, vi } from 'vitest';
import { serializeBrowserOperation } from '../musicVideo/publish/browser.js';
import { withStitchBrowser } from './browser.js';

it('waits for an existing shared browser driver and rechecks authorization before opening a tab', async () => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const first = serializeBrowserOperation(async () => { entered.resolve(); await release.promise; }, { label: 'Prior fixture operation' });
  await entered.promise;
  const connect = vi.fn();
  const beforeOpen = vi.fn(async () => { throw new Error('grant revoked while queued'); });
  const queued = withStitchBrowser({}, {}, vi.fn(), { connect, beforeOpen });
  await new Promise(resolve => setImmediate(resolve));
  expect(beforeOpen).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  release.resolve();
  await first;
  await expect(queued).rejects.toThrow('grant revoked while queued');
  expect(beforeOpen).toHaveBeenCalledOnce();
  expect(connect).not.toHaveBeenCalled();
});

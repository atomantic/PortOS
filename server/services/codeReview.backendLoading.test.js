import { afterEach, expect, it, vi } from 'vitest';
import { mockJsonResponse } from '../lib/testHelper.js';

vi.mock('./settings.js', () => ({
  getSettings: async () => ({}),
  refreshSettingsIfChangedOnDisk: vi.fn(),
  settingsEvents: { on: vi.fn() },
}));
vi.mock('./lmStudioManager.js', () => { throw new Error('Manager unavailable'); });
vi.mock('./ollamaManager.js', () => { throw new Error('Manager unavailable'); });
// No toolkit instance (the claim bridge): the `ollama` record is read from the provider store.
vi.mock('../lib/aiToolkit/providers.js', () => ({ createProviderService: () => ({ getProviderById: async () => null }) }));

import { getCodeReviewDefaults, runLocalCodeReview } from './codeReview.js';

afterEach(() => vi.unstubAllGlobals());

it('reads defaults without managers and reviews an explicit endpoint when capability loading fails', async () => {
  expect(await getCodeReviewDefaults()).toMatchObject({ reviewers: [] });
  const fetchMock = vi.fn().mockResolvedValue(mockJsonResponse({
    message: { role: 'assistant', content: 'No findings.' }, done: true,
  }));
  vi.stubGlobal('fetch', fetchMock);

  expect(await runLocalCodeReview({
    backend: 'ollama', model: 'example-coder', effort: 'high',
    diff: 'example diff', baseUrl: 'http://localhost:11434',
  })).toMatchObject({ ok: true, findings: 'No findings.' });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/chat');
  const prompt = JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content;
  expect(prompt).toContain('do not run commands or open files');
  expect(prompt).not.toContain('When repository tools are available');
  // An unknown window still sends a prompt-sized `num_ctx`, never the daemon default.
  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(body).toMatchObject({ think: 'high', options: { temperature: 0.2 } });
  expect(body.options.num_ctx).toBeGreaterThanOrEqual(8192);
});

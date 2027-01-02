// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./apiCore.js', () => ({
  request: vi.fn(),
}));

let request;
let api;

beforeEach(async () => {
  vi.resetModules();
  ({ request } = await import('./apiCore.js'));
  api = await import('./apiSprites.js');
  request.mockReset();
  request.mockResolvedValue([]);
});

describe('apiSprites', () => {
  it('requests /sprites by default and appends ?view=summary when requested', async () => {
    await api.listSpriteRecords();
    expect(request).toHaveBeenCalledWith('/sprites', {});

    await api.listSpriteRecords({ view: 'summary', silent: true });
    expect(request).toHaveBeenCalledWith('/sprites?view=summary', { silent: true });
  });
});

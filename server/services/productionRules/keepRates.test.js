import { expect, it, vi } from 'vitest';
import { readKeepRates } from './keepRates.js';

const stores = vi.hoisted(() => ({ refreshProjectFields: vi.fn(), listFilmTakeOutcomes: vi.fn(), listAssetModels: vi.fn() }));
vi.mock('../musicVideo/projects/projects.js', () => ({ refreshProjectFields: stores.refreshProjectFields }));
vi.mock('../writersRoom/filmTakeUsage.js', () => ({ listFilmTakeOutcomes: stores.listFilmTakeOutcomes }));
vi.mock('../mediaAssetIndex/db.js', () => ({ listAssetModels: stores.listAssetModels }));

const take = (kind, assetId, selected) => ({ kind, assetId, status: selected ? 'candidate' : 'rejected', reasons: [], selected });

it('counts each picture and clip once per model, kept when any shot of any project uses it', async () => {
  stores.refreshProjectFields.mockResolvedValue([
    { id: 'mv-1', takes: [take('video', 'v1', false), take('video', 'v2', false), take('image', 's1.png', true), take('video', 'none', true), take('video', 'old', true)] },
    // A later version of the same video, which copies its takes and uses one of them.
    { id: 'mv-2', takes: [take('video', 'v1', true), take('video', 'v2', false)] },
  ]);
  stores.listFilmTakeOutcomes.mockResolvedValue([{ id: 'wr-1', takes: [take('image', 's2.png', false), take('endImage', 's3.png', false)] }]);
  // The index leaves out what was made before the period.
  stores.listAssetModels.mockResolvedValue(new Map([
    ['video:v1', 'model-a'], ['video:v2', 'model-a'], ['video:none', null], ['image:s1.png', 'model-b'], ['image:s2.png', 'model-b'], ['image:s3.png', 'model-b'],
  ]));
  expect(await readKeepRates()).toEqual({
    days: 90, minimum: 20,
    stills: [{ model: 'model-b', takes: 3, kept: 1 }],
    clips: [{ model: 'model-a', takes: 2, kept: 1 }],
    noModel: { stills: 0, clips: 1 },
  });
  expect(stores.listAssetModels.mock.calls[0][0]).toContain('video:old');
});

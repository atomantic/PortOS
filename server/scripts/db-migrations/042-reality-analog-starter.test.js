import { beforeEach, expect, it, vi } from 'vitest';
import { REALITY_STARTER_V1 } from '../../lib/realityStarterV1.js';
import { REALITY_STARTER_V2 } from '../../lib/realityStarterV2.js';
import { up } from './042-reality-analog-starter.js';

const query = vi.fn();
const client = { query };

beforeEach(() => query.mockReset());

it('upgrades exact shipped V1 defaults under a row lock and preserves canon and media', async () => {
  const data = { id: 'universe-reality', name: 'Reality', factual: true, ...structuredClone(REALITY_STARTER_V1), characters: [{ id: 'example-character' }], styleImageRefs: ['example.png'] };
  data.influences = Object.fromEntries(Object.entries(data.influences).reverse());
  query.mockResolvedValueOnce({ rows: [{ data, deleted: false }] }).mockResolvedValueOnce({});
  await up(client);
  expect(query.mock.calls[0][0]).toContain('FOR UPDATE');
  expect(JSON.parse(query.mock.calls[1][1][1])).toMatchObject({ ...data, ...REALITY_STARTER_V2 });
});

it.each([
  { deleted: true }, { styleNotes: 'My own photography' }, { locked: { influencesEmbrace: true } }, { visualProfile: { version: 1 } },
])('preserves customization, locks, explicit profiles and tombstones: %j', async patch => {
  const data = { id: 'universe-reality', name: 'Reality', factual: true, ...structuredClone(REALITY_STARTER_V1), ...patch };
  query.mockResolvedValue({ rows: [{ data, deleted: false }] });
  await up(client);
  expect(query).toHaveBeenCalledTimes(1);
});

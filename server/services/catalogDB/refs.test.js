import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/db.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  afterTransactionCommit: vi.fn(),
}));
vi.mock('./identityAccess.js', () => ({
  assertCatalogIdentityWritable: vi.fn(async (id) => id),
  assertCatalogAssociationRemovable: vi.fn(async () => {}),
}));
vi.mock('./ingredients.js', () => ({}));
vi.mock('../catalog/catalogRefResolver.js', () => ({}));

import { afterTransactionCommit, query, withTransaction } from '../../lib/db.js';
import { catalogEvents } from '../catalog/catalogEvents.js';
import { linkIngredientToRef, linkIngredientsToCreativeDirector, linkIngredientsToSeries, unlinkIngredientFromRef } from './refs.js';

const ingredients = [
  { id: 'cat-chr-example', type: 'character' },
  { id: 'cat-place-example', type: 'place' },
];

describe.each([
  ['series', linkIngredientsToSeries, 'canon-place'],
  ['creative-director', linkIngredientsToCreativeDirector, 'location'],
])('%s batch ref links', (kind, linkBatch, placeRole) => {
  const committed = [];
  const notify = vi.fn();
  const failure = new Error('ref insert failed');
  let failOnId;

  beforeEach(() => {
    vi.clearAllMocks();
    committed.length = 0;
    failOnId = null;
    catalogEvents.on('assets-changed', notify);
    withTransaction.mockImplementation(async (work) => {
      const pending = [];
      const callbacks = [];
      const client = {
        async query(_sql, params) {
          expect(notify).not.toHaveBeenCalled();
          if (params[0] === failOnId) throw failure;
          pending.push(params);
        },
      };
      afterTransactionCommit.mockImplementation((owner, callback) => {
        expect(owner).toBe(client);
        callbacks.push(callback);
      });
      await work(client);
      committed.push(...pending);
      callbacks.forEach((callback) => callback());
    });
  });

  afterEach(() => catalogEvents.off('assets-changed', notify));

  it('commits all valid links and then announces them', async () => {
    expect(await linkBatch('target', [null, ...ingredients, {}])).toEqual(ingredients);
    expect(query).not.toHaveBeenCalled();
    expect(committed).toEqual([
      [ingredients[0].id, kind, 'target', 'cast'],
      [ingredients[1].id, kind, 'target', placeRole],
    ]);
    expect(notify.mock.calls).toEqual(ingredients.map(({ id }) => [{ ingredientId: id }]));
  });

  it('rejects a mid-batch failure without committing links or announcing changes', async () => {
    failOnId = ingredients[1].id;
    await expect(linkBatch('target', ingredients)).rejects.toBe(failure);
    expect(query).not.toHaveBeenCalled();
    expect(committed).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
  });
});

describe('host record cast changes', () => {
  const changed = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockResolvedValue({ rows: [] });
    catalogEvents.on('refs-changed', changed);
  });
  afterEach(() => catalogEvents.off('refs-changed', changed));

  it('announces the host record once an ingredient is linked or unlinked', async () => {
    await linkIngredientToRef('cat-chr-example', 'work', 'wr-work-1', 'cast');
    expect(changed).toHaveBeenLastCalledWith({ refKind: 'work', refId: 'wr-work-1' });
    changed.mockClear();
    await unlinkIngredientFromRef('cat-chr-example', 'work', 'wr-work-2', 'cast');
    expect(changed.mock.calls).toEqual([[{ refKind: 'work', refId: 'wr-work-2' }]]);
  });

  it('waits for the transaction to commit before announcing', async () => {
    const callbacks = [];
    afterTransactionCommit.mockImplementation((_client, callback) => callbacks.push(callback));
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    await linkIngredientToRef('cat-chr-example', 'work', 'wr-work-1', 'cast', { client });
    expect(changed).not.toHaveBeenCalled();
    callbacks.forEach((callback) => callback());
    expect(changed).toHaveBeenCalledTimes(1);
  });
});

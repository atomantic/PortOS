import { beforeEach, describe, expect, it, vi } from 'vitest';
const { getIngredient, listMediaForIngredient, assertCatalogIdentityWritable } = vi.hoisted(() => ({
  getIngredient: vi.fn(), listMediaForIngredient: vi.fn(), assertCatalogIdentityWritable: vi.fn(),
}));
vi.mock('../catalogDB/ingredients.js', () => ({ getIngredient }));
vi.mock('../catalogDB/media.js', () => ({ listMediaForIngredient }));
vi.mock('../catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable }));
import { catalogViewEditAttachment } from './catalogViewEdit.js';

const original = { mediaKey: 'front.png', kind: 'reference' };
const body = { ...original, slot: 'front' };
const image = { ...original, ingredientId: 'record', library: { view: { slot: 'front', fovDeg: 40 },
  variant: { label: 'Example' }, tags: ['costume'], guide: true, derivedFrom: { mediaKey: 'older.png', kind: 'reference' } } };

beforeEach(() => {
  vi.clearAllMocks();
  getIngredient.mockResolvedValue({ id: 'record' });
  listMediaForIngredient.mockResolvedValue([image]);
});

describe('contextual catalog view edit attachment', () => {
  it('files an unassigned candidate with the exact source lineage and no camera/map/guide carryover', async () => {
    expect(await catalogViewEditAttachment('record', body)).toEqual({
      ingredientId: 'record', kind: 'reference', role: 'view-edit:front',
      library: { variant: { label: 'Example' }, tags: ['costume'], guide: false, derivedFrom: original },
    });
    expect(assertCatalogIdentityWritable).toHaveBeenCalledWith('record');
  });
  it.each([
    { mediaKey: 'different.png' }, { kind: 'portrait' }, { slot: 'side' },
  ])('rejects a changed source identity %o', async patch => {
    await expect(catalogViewEditAttachment('record', { ...body, ...patch })).rejects.toMatchObject({ status: 409 });
  });
  it.each([{ retained: true }, { readOnly: true }, { ingredientId: 'another' }, { deleted: true }])('rejects a non-writable source %o', async patch => {
    listMediaForIngredient.mockResolvedValueOnce([{ ...image, ...patch }]);
    await expect(catalogViewEditAttachment('record', body)).rejects.toMatchObject({ status: 409 });
  });
});

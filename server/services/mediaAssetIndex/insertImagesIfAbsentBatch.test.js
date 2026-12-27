import { describe, expect, it, vi } from 'vitest';
import { insertImagesIfAbsentBatch } from './db.js';
import { imageToRow } from './logic.js';

function makeImageRows(count, prefix = 'img') {
  return Array.from({ length: count }, (_, i) => imageToRow({
    filename: `${prefix}-${i}.png`,
    path: `/data/images/${prefix}-${i}.png`,
    createdAt: '2026-01-01T00:00:00.000Z',
    filmImportWorkId: 'wr-work-test',
  }));
}

describe('insertImagesIfAbsentBatch', () => {
  it('validates arguments and is a no-op for an empty array', async () => {
    const client = { query: vi.fn() };
    await insertImagesIfAbsentBatch([], client);
    expect(client.query).not.toHaveBeenCalled();

    await expect(insertImagesIfAbsentBatch([], null)).rejects.toThrow(/transaction/i);
    await expect(insertImagesIfAbsentBatch(null, client)).rejects.toThrow(/transaction/i);
    await expect(insertImagesIfAbsentBatch([{ mediaKey: 'video:v1', kind: 'video', ref: 'v1' }], client))
      .rejects.toThrow(/image row/i);
  });

  it('inserts 100 images in a single batched SQL round-trip when all rows are new', async () => {
    const rows = makeImageRows(100);
    const client = {
      query: vi.fn(async (sql) => {
        if (sql.includes('INSERT INTO media_assets')) {
          return { rows: rows.map((r) => ({ media_key: r.mediaKey })), rowCount: rows.length };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    };

    await insertImagesIfAbsentBatch(rows, client);
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.query.mock.calls[0][0]).toContain('ON CONFLICT (media_key) DO NOTHING');
    expect(client.query.mock.calls[0][1]).toHaveLength(100 * 6);
  });

  it('verifies pre-existing rows in one batched FOR UPDATE query and allows matching entries', async () => {
    const rows = makeImageRows(4);
    const client = {
      query: vi.fn(async (sql) => {
        if (sql.includes('INSERT INTO media_assets')) {
          return { rows: [{ media_key: rows[0].mediaKey }, { media_key: rows[2].mediaKey }], rowCount: 2 };
        }
        if (sql.includes('SELECT media_key, kind, ref FROM media_assets')) {
          return {
            rows: [
              { media_key: rows[1].mediaKey, kind: 'image', ref: rows[1].ref },
              { media_key: rows[3].mediaKey, kind: 'image', ref: rows[3].ref },
            ],
            rowCount: 2,
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    };

    await insertImagesIfAbsentBatch(rows, client);
    expect(client.query).toHaveBeenCalledTimes(2);
    expect(client.query.mock.calls[1][1]).toEqual([[rows[1].mediaKey, rows[3].mediaKey]]);
  });

  it('throws 409 FILM_BUNDLE_CONFLICT when an existing row has a conflicting kind or ref', async () => {
    const rows = makeImageRows(2);
    const client = {
      query: vi.fn(async (sql) => {
        if (sql.includes('INSERT INTO media_assets')) {
          return { rows: [{ media_key: rows[0].mediaKey }], rowCount: 1 };
        }
        if (sql.includes('SELECT media_key, kind, ref FROM media_assets')) {
          return {
            rows: [{ media_key: rows[1].mediaKey, kind: 'image', ref: 'different-file.png' }],
            rowCount: 1,
          };
        }
        throw new Error(`Unexpected query: ${sql}`);
      }),
    };

    await expect(insertImagesIfAbsentBatch(rows, client))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CONFLICT' });
  });

  it('deduplicates identical keys in-batch and rejects conflicting duplicate keys with 409', async () => {
    const [row] = makeImageRows(1);
    const okClient = {
      query: vi.fn(async () => ({ rows: [{ media_key: row.mediaKey }], rowCount: 1 })),
    };
    await insertImagesIfAbsentBatch([row, { ...row }], okClient);
    expect(okClient.query).toHaveBeenCalledTimes(1);
    expect(okClient.query.mock.calls[0][1]).toHaveLength(6);

    const conflictClient = { query: vi.fn() };
    await expect(insertImagesIfAbsentBatch([row, { ...row, ref: 'other.png' }], conflictClient))
      .rejects.toMatchObject({ status: 409, code: 'FILM_BUNDLE_CONFLICT' });
    expect(conflictClient.query).not.toHaveBeenCalled();
  });
});

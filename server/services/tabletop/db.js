/**
 * PostgreSQL leaf I/O for tabletop (board game) records: the full sanitized record in JSONB, name/updated_at mirrored.
 *
 * Storage: `db-primary` — machine-local, never federated (no sync cursor or
 * tombstone; hard deletes), because every component's art is a gallery image
 * on this machine and the record only holds its filename.
 */

import { createJsonbLeafDb } from '../../lib/jsonbLeafDb.js';

export const { readRaw, listRaw, writeRaw, deleteRaw } = createJsonbLeafDb({
  table: 'tabletop_games',
  orderBy: [['updated_at', 'DESC'], ['id', 'ASC']],
  mirrorColumns: {
    name: record => record.name,
  },
});

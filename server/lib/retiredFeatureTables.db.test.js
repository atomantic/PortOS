import { afterAll, describe, expect, it } from 'vitest';
import { checkHealth, close, withTransaction } from './db.js';
import { requireDbOrSkip } from './dbTestGate.js';
import { countRetiredTables, dropRetiredTables } from './retiredFeatureTables.js';
import { getRetiredFeature } from './retiredFeatures.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('lib/retiredFeatureTables.db.test', health.connected, 'disposable PostgreSQL unavailable');
const BEEPER_TABLES = getRetiredFeature('beeper').tables;

describe.skipIf(!runDb)('retired Beeper tables on PostgreSQL', () => {
  afterAll(async () => { await close(); });

  it('counts the lingering tables, then drops them with their audit snapshots and leaves Tribe intact', async () => {
    await withTransaction(async (client) => {
      // Every table here is a disposable one in this connection's temporary schema.
      await client.query('SET LOCAL search_path TO pg_temp');
      await client.query('CREATE TEMP TABLE record_audit (table_name TEXT NOT NULL, record_id TEXT NOT NULL)');
      await client.query('CREATE TEMP TABLE tribe_people (id TEXT PRIMARY KEY)');
      await client.query('CREATE TEMP TABLE beeper_conversations (id TEXT PRIMARY KEY)');
      await client.query(`CREATE TEMP TABLE beeper_participants (
        conversation_id TEXT REFERENCES beeper_conversations(id) ON DELETE CASCADE,
        tribe_person_id TEXT REFERENCES tribe_people(id) ON DELETE SET NULL)`);
      await client.query('CREATE TEMP TABLE tribe_identities (person_id TEXT REFERENCES tribe_people(id) ON DELETE CASCADE)');
      await client.query("INSERT INTO tribe_people VALUES ('example-person')");
      await client.query("INSERT INTO beeper_conversations VALUES ('example-conversation')");
      await client.query("INSERT INTO beeper_participants VALUES ('example-conversation', 'example-person')");
      await client.query("INSERT INTO tribe_identities VALUES ('example-person')");
      await client.query(`INSERT INTO record_audit VALUES
        ('beeper_participants', 'one'), ('tribe_identities', 'two'), ('tribe_people', 'three')`);
      expect(await countRetiredTables(BEEPER_TABLES, client)).toEqual([
        { name: 'beeper_participants', rows: 1 }, { name: 'beeper_conversations', rows: 1 }, { name: 'tribe_identities', rows: 1 },
      ]);

      expect(await dropRetiredTables(BEEPER_TABLES, client)).toEqual({ tablesDropped: 3, auditRowsRemoved: 2 });
      const left = await client.query("SELECT to_regclass('beeper_conversations') AS conversations, to_regclass('tribe_identities') AS identities");
      expect(left.rows).toEqual([{ conversations: null, identities: null }]);
      expect((await client.query('SELECT id FROM tribe_people')).rows).toEqual([{ id: 'example-person' }]);
      expect((await client.query('SELECT table_name FROM record_audit')).rows).toEqual([{ table_name: 'tribe_people' }]);
    });
  });
});

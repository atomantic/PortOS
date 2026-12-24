/** Real PostgreSQL library/assignment round trip; run only via test:db. */
import { beforeAll, afterAll, describe, it, expect, vi } from 'vitest';
import { access, mkdtemp, rm, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NEUTRAL_VOICE, SAMPLE_RATE } from '../../lib/voice/sampleControls.js';
import { pcmToWavBuffer } from '../../lib/chiptuneRender.js';
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
let root;
let beforeRemove;
let rejectCommit = false;
vi.mock('../../lib/db.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, withTransaction: work => actual.withTransaction(async client => {
    const result = await work(client);
    if (rejectCommit) {
      // The update succeeds. PostgreSQL only detects the duplicate when it commits.
      await client.query('CREATE TEMP TABLE voice_commit_probe (n int UNIQUE DEFERRABLE INITIALLY DEFERRED) ON COMMIT DROP');
      await client.query('INSERT INTO voice_commit_probe VALUES (1), (1)');
    }
    return result;
  }) };
});
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, rm: async (path, options) => {
    await beforeRemove?.(path);
    return actual.rm(path, options);
  } };
});
vi.mock('../../lib/paths.js', async () => {
  const actual = await vi.importActual('../../lib/paths.js');
  return { ...actual, PATHS: { ...actual.PATHS, get voiceProfiles() { return root; } } };
});
// Exercise the real universe lookup against PG while avoiding the test-only file backend.
vi.mock('../universeBuilder/storeFacade.js', async () => {
  const { readRaw } = await import('../universeBuilder/db.js');
  return { store: () => ({ loadOne: readRaw }) };
});
vi.mock('./aukRuntime.js', () => ({ synthesizeAuk: async () => {
  const wav = Buffer.alloc(48); wav.write('RIFF', 0); wav.write('WAVE', 8);
  return { wav, modelRevision: 'test-auk', latencyMs: 10 };
} }));
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const runDb = requireDbOrSkip('voice/studio.db.test', health.connected, health.error || 'Test database unavailable');
const { createStudioVoice, assignStudioVoice } = await import('./studio.js');
const { deleteVoiceProfile, deleteVoiceProfilesForUniverse, getVoiceProfile, listVoiceProfiles, listStudioProfiles, recordVoiceProfileRender, resolveCharacterVoice } = await import('./profiles.js');
const ids = [];
/** Write a one-character universe and return that character's binding. */
async function seedUniverse(universeId) {
  const characterId = 'example-character';
  await writeRaw(universeId, { id: universeId, name: 'Example universe', schemaVersion: 5,
    characters: [{ id: characterId, name: 'Example character' }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  return { universeId, characterId };
}
/** Add the history an edit would leave, under the given audited table. */
const seedAudit = (recordId, table = 'voice_profiles') => query(
  "INSERT INTO record_audit (table_name, record_id, action, row_snapshot) VALUES ($1, $2, 'tombstone', '{}'::jsonb)",
  [table, recordId],
);
async function auditRows(...recordIds) {
  const { rows } = await query(
    'SELECT table_name, record_id FROM record_audit WHERE record_id = ANY($1::text[])', [recordIds],
  );
  return rows.map(row => `${row.table_name}:${row.record_id}`).sort();
}
const { writeRaw } = await import('../universeBuilder/db.js');
beforeAll(async () => {
  if (!health.connected) return;
  await ensureSchema();
  root = await mkdtemp(join(tmpdir(), 'voice-studio-db-'));
});
afterAll(async () => {
  if (health.connected && ids.length) await query("DELETE FROM voice_profiles WHERE id = ANY($1::text[]) OR data->>'originProfileId' = ANY($1::text[])", [ids]);
  if (health.connected && ids.length) {
    await query('DELETE FROM universes WHERE id = ANY($1::text[])', [ids]);
    await query('DELETE FROM voice_profile_renders WHERE issue_id = ANY($1::text[])', [ids]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1::text[])', [ids]);
  }
  if (root) await rm(root, { recursive: true, force: true });
  await close();
});
describe.runIf(runDb)('Voice Studio database contract', () => {
  it('keeps the generator settings and refuses malformed WAVs or edits outside the source', async () => {
    const { createSampleVoice, addSampleOutput } = await import('./studioSamples.js');
    const generator = { engine: 'piper', voice: 'test-voice', text: 'Another line.' };
    const base = pcmToWavBuffer(new Float32Array(9600).fill(0.2), { sampleRate: SAMPLE_RATE });
    const baseBase64 = base.toString('base64');
    const output = { label: 'First', settings: NEUTRAL_VOICE, start: 0, end: 9600, audioBase64: baseBase64 };
    const request = { label: 'Reading', generator, baseBase64, output };
    await expect(createSampleVoice({ ...request, baseBase64: base.subarray(0, -4).toString('base64') })).rejects.toMatchObject({ status: 400 });
    const voice = await createSampleVoice(request);
    ids.push(voice.id);
    await expect(addSampleOutput(voice.id, { ...output, end: 4800 })).rejects.toMatchObject({ status: 400 });
    await expect(addSampleOutput(voice.id, { ...output, start: 4800, end: 14400 })).rejects.toMatchObject({ status: 400 });
    const read = await getVoiceProfile(voice.id);
    expect(read.sample.generator).toEqual(generator);
    expect(read.sample.outputs).toHaveLength(1);
    await deleteVoiceProfile(voice.id);
  });

  it('reopens a sample, keeps concurrent edits, deletes a single WAV and withdraws the base with its AuK origin', async () => {
    const { createSampleVoice, addSampleOutput, deleteSampleOutput } = await import('./studioSamples.js');
    const { promoteVoiceProfile } = await import('./profiles.js');
    const origin = await createStudioVoice({ label: 'Example', instructions: 'Warm', text: 'Example line' });
    ids.push(origin.id);
    const audio = frames => pcmToWavBuffer(new Float32Array(frames).fill(0.2), { sampleRate: SAMPLE_RATE }).toString('base64');
    const baseBase64 = audio(9600);
    const output = { label: 'First', settings: NEUTRAL_VOICE, start: 0, end: 4800, audioBase64: audio(4800) };
    const voice = await createSampleVoice({ label: 'Test take', baseBase64, output, from: origin.id });
    ids.push(voice.id);
    const dir = join(root, voice.id, 'source');
    await Promise.all(['Second', 'Third'].map(label => addSampleOutput(voice.id, { ...output, label })));
    const read = await getVoiceProfile(voice.id);
    expect(read.sample.outputs.map(item => item.label).sort()).toEqual(['First', 'Second', 'Third']);
    expect(read.originProfileId).toBe(origin.id);
    expect(read.sample.outputs[0].settings).toEqual(NEUTRAL_VOICE);
    expect(await readFile(join(dir, 'base.wav'), 'base64')).toBe(baseBase64);
    const path = join(dir, `${read.sample.outputs[0].id}.wav`);
    expect(await readFile(path, 'base64')).toBe(output.audioBase64);
    rejectCommit = true;
    try {
      await expect(deleteSampleOutput(voice.id, read.sample.outputs[0].id)).rejects.toMatchObject({ code: '23505' });
    } finally {
      rejectCommit = false;
    }
    expect((await getVoiceProfile(voice.id)).sample.outputs).toEqual(read.sample.outputs);
    expect(await readFile(path, 'base64')).toBe(output.audioBase64);
    await deleteSampleOutput(voice.id, read.sample.outputs[0].id);
    await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await getVoiceProfile(voice.id)).sample.outputs).toHaveLength(2);
    await expect(promoteVoiceProfile(voice.id)).rejects.toMatchObject({ status: 409 });
    await deleteVoiceProfile(origin.id);
    expect(await getVoiceProfile(voice.id)).toBeNull();
    await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('allows multiple unbound voices and atomically serializes competing assignments', async () => {
    const first = await createStudioVoice({ label: 'Example first', instructions: 'Warm alto', text: 'Hello there.' }); ids.push(first.id);
    const second = await createStudioVoice({ label: 'Example second', instructions: 'Low tenor', text: 'Hello there.' }); ids.push(second.id);
    const page = await listStudioProfiles({ limit: 1 });
    const next = await listStudioProfiles({ limit: 1, cursor: page.nextCursor });
    expect(page.items).toHaveLength(1);
    expect(next.items).toHaveLength(1);
    expect(page.items[0].id).not.toBe(next.items[0].id);
    expect(page.items[0]).not.toHaveProperty('sourceAssets');
    expect(page.items[0]).not.toHaveProperty('inference');
    expect(page.total).toBeGreaterThanOrEqual(2);
    await expect(listStudioProfiles({ cursor: 'not-a-cursor' })).rejects.toMatchObject({ status: 400, code: 'INVALID_CURSOR' });
    // Date.parse accepts "1" but the ::timestamptz cast does not: it must be the coded 400, not a 500.
    const forged = Buffer.from(JSON.stringify(['1', 'profile-a'])).toString('base64url');
    await expect(listStudioProfiles({ cursor: forged })).rejects.toMatchObject({ status: 400, code: 'INVALID_CURSOR' });
    const target = await seedUniverse(first.id);
    const copies = await Promise.all([assignStudioVoice(first.id, target), assignStudioVoice(second.id, target)]);
    const bound = await listVoiceProfiles(target);
    expect(bound).toHaveLength(2);
    expect(bound.filter(profile => profile.approval.status === 'approved')).toHaveLength(1);
    expect(await resolveCharacterVoice(target)).toMatchObject({ source: 'profile', profileId: expect.any(String) });
    expect(copies.map(profile => profile.originProfileId).sort()).toEqual([first.id, second.id].sort());
    expect((await listVoiceProfiles()).filter(profile => ids.includes(profile.id)).every(profile => profile.library && profile.binding.universeId === null)).toBe(true);
  });

  it('rolls back a failed withdrawal and removes copies and render provenance on retry', async () => {
    const source = await createStudioVoice({ label: 'Example source', instructions: 'Warm alto', text: 'Hello there.' });
    ids.push(source.id);
    const unrelated = await createStudioVoice({ label: 'Separate voice', instructions: 'Low tenor', text: 'Hello there.' });
    ids.push(unrelated.id);
    const target = await seedUniverse(source.id);
    const copy = await assignStudioVoice(source.id, target);
    async function record(profile, lineId = profile.id) {
      await recordVoiceProfileRender({
        issueId: source.id, lineId, audioFilename: 'example.wav',
        provenance: { profileId: profile.id, profileRevision: profile.version, engine: profile.engine },
      });
    }
    async function recordedProfiles() {
      const { rows } = await query('SELECT profile_id FROM voice_profile_renders WHERE issue_id = $1', [source.id]);
      return rows.map(row => row.profile_id).sort();
    }
    await Promise.all([source, copy, unrelated].map(profile => record(profile)));
    for (const profile of [source, copy, unrelated]) await seedAudit(profile.id);
    await seedAudit(source.id, 'universes');
    ids.push(copy.id);
    const history = await auditRows(source.id, copy.id, unrelated.id);

    const sourceDir = join(root, source.id);
    const error = Object.assign(new Error('Source directory is busy'), { code: 'EBUSY' });
    beforeRemove = path => { if (path === sourceDir) throw error; };
    try {
      await expect(deleteVoiceProfile(source.id)).rejects.toBe(error);
    } finally {
      beforeRemove = undefined;
    }
    expect(await getVoiceProfile(source.id)).toMatchObject({ id: source.id });
    expect(await getVoiceProfile(copy.id)).toMatchObject({ originProfileId: source.id });
    expect(await recordedProfiles()).toEqual([source.id, copy.id, unrelated.id].sort());
    expect(await auditRows(source.id, copy.id, unrelated.id)).toEqual(history);
    await access(join(sourceDir, 'source', 'reference.wav'));
    await expect(access(join(root, copy.id))).rejects.toMatchObject({ code: 'ENOENT' });

    const removing = Promise.withResolvers();
    const proceed = Promise.withResolvers();
    beforeRemove = async path => {
      if (path !== sourceDir) return;
      removing.resolve();
      await proceed.promise;
    };
    const withdrawing = deleteVoiceProfile(source.id);
    let lateRender;
    let lateAssignment;
    try {
      await Promise.race([removing.promise, withdrawing]);
      lateRender = record(copy, 'late-line');
      lateAssignment = expect(assignStudioVoice(source.id, target)).rejects.toMatchObject({ code: 'VOICE_PROFILE_NOT_FOUND' });
    } finally {
      proceed.resolve();
      beforeRemove = undefined;
      await Promise.all([withdrawing, lateRender, lateAssignment]);
    }
    expect(await getVoiceProfile(source.id)).toBeNull();
    expect(await getVoiceProfile(copy.id)).toBeNull();
    expect(await recordedProfiles()).toEqual([unrelated.id]);
    expect(await auditRows(source.id, copy.id, unrelated.id))
      .toEqual([`universes:${source.id}`, `voice_profiles:${unrelated.id}`].sort());
    await expect(access(sourceDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await access(join(root, unrelated.id, 'source', 'reference.wav'));
  });

  it('leaves no audit snapshot when a universe takes its voices with it', async () => {
    const source = await createStudioVoice({ label: 'Example universe source', instructions: 'Warm alto', text: 'Hello there.' });
    ids.push(source.id);
    const target = await seedUniverse(source.id);
    const copy = await assignStudioVoice(source.id, target);
    ids.push(copy.id);
    await seedAudit(copy.id);

    await deleteVoiceProfilesForUniverse(source.id);

    expect(await getVoiceProfile(copy.id)).toBeNull();
    expect(await auditRows(copy.id)).toEqual([]);
  });
});

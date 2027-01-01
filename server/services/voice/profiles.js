/**
 * Machine-local character voice profiles (#5380, #5381).
 *
 * Universe characters retain only portable voice direction and their legacy
 * namespaced preset id. This module owns the local, DB-primary binding that
 * can be promoted independently on each install, plus the managed directory
 * that holds benchmark renders, training runs, and local engine artifacts.
 *
 * Storage: `db-primary` — machine-local, never federated. `voice_profiles` /
 * `voice_profile_renders` bind `(universeId, characterId)` and the latest rendered line
 * per `(issueId, lineId)`; portable records never store a local profile id. Assets live
 * under `data/voice-profiles/<profileId>/`; backup covers the dump and that directory.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { decodeKeysetCursor, encodeKeysetCursor, isIsoTimestamp } from '../../lib/http/keysetCursor.js';
import { PATHS } from '../../lib/paths.js';
import { writeFileGuarded } from '../../lib/fileUtils.js';
import { createFileWorkFence, createRecordWriteQueue } from '../../lib/fileWriteQueue.js';
import { trimTo } from '../../lib/textUtils.js';
import { storedSampleSchema } from '../../lib/voice/sampleValidation.js';
import { toPgJson } from '../../lib/pgJson.js';

const VOICE_PROFILE_ENGINES = new Set(['kokoro', 'piper', 'qwen3-tts', 'auk', 'zonos-mini']);
const VOICE_PROFILE_KINDS = new Set(['preset', 'designed', 'cloned', 'fine-tuned']);
const VOICE_PROFILE_ROUTES = new Set(['studio', 'interactive']);

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9-]{0,79}$/;
const MAX_ID = 160;
const MAX_LABEL = 160;
const MAX_REVISION = 240;
const MAX_BENCHMARK_LINES = 12;
const MAX_RENDER_ID = 160;
const DEFAULT_DELIVERY = Object.freeze({ rate: 1, pitchSemitones: null, formantSemitones: null });
const DEFAULT_MASTERING = Object.freeze({ chain: ['preset-output:unprocessed'] });
const SAFE_ASSET_BASENAME = /^[a-z0-9][a-z0-9._-]{0,159}$/i;

const timestamp = () => new Date().toISOString();
const positiveInteger = (value, fallback = 1) =>
  Number.isInteger(value) && value > 0 ? value : fallback;

export function parsePresetVoiceId(voiceId) {
  const value = trimTo(voiceId, MAX_ID);
  const match = /^([a-z][a-z0-9-]*):([^:\s]+)$/i.exec(value);
  if (!match) return null;
  const engine = match[1].toLowerCase();
  const normalizedEngine = engine === 'qwen3' ? 'qwen3-tts' : engine;
  if (!VOICE_PROFILE_ENGINES.has(normalizedEngine)) return null;
  return { engine: normalizedEngine, voice: match[2], voiceId: `${normalizedEngine}:${match[2]}` };
}

const sanitizeRoutes = (raw) => Object.fromEntries(
  [...VOICE_PROFILE_ROUTES].map((route) => [route, {
    enabled: raw?.[route]?.enabled === true,
    maxFirstAudioMs: Number.isFinite(raw?.[route]?.maxFirstAudioMs)
      ? Math.max(50, Math.round(raw[route].maxFirstAudioMs))
      : (route === 'interactive' ? 900 : null),
  }]),
);

const boundedNumber = (value, min, max, fallback) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;

const sanitizeDelivery = (raw) => ({
  rate: boundedNumber(raw?.rate, 0.25, 4, DEFAULT_DELIVERY.rate),
  pitchSemitones: null,
  formantSemitones: null,
});

const sanitizeMastering = (raw) => ({
  chain: Array.isArray(raw?.chain)
    ? raw.chain.map((step) => trimTo(step, 80)).filter(Boolean).slice(0, 12)
    : [...DEFAULT_MASTERING.chain],
});

const sanitizeInference = (raw) => ({
  seed: Number.isInteger(raw?.seed) ? raw.seed : 42,
  instructions: trimTo(raw?.instructions, 2000) || null,
  rate: boundedNumber(raw?.rate, 0.25, 4, 1.0),
  checkpointPath: trimTo(raw?.checkpointPath, 500) || null,
  modelId: trimTo(raw?.modelId, 160) || null,
  pitchSemitones: boundedNumber(raw?.pitchSemitones, -12, 12, 0),
  genSeconds: boundedNumber(raw?.genSeconds, 2, 12, 4),
});

const sanitizeBenchmark = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const renderedAt = trimTo(raw.renderedAt, 64);
  const lines = Array.isArray(raw.lines) ? raw.lines.map((line) => {
    const filename = trimTo(line?.filename, 200);
    if (!filename) return null;
    return {
      key: trimTo(line.key, 64),
      text: trimTo(line.text, 1000),
      filename,
      latencyMs: Number.isFinite(line.latencyMs) ? Math.max(0, Math.round(line.latencyMs)) : null,
      engine: VOICE_PROFILE_ENGINES.has(line.engine) ? line.engine : null,
      modelRevision: trimTo(line.modelRevision, MAX_REVISION) || null,
      effectiveControls: {
        rate: Number.isFinite(line?.effectiveControls?.rate) ? line.effectiveControls.rate : null,
      },
    };
  }).filter(Boolean).slice(0, MAX_BENCHMARK_LINES) : [];
  if (!renderedAt || (lines.length === 0 && !Number.isFinite(raw.interactiveLatencyMs))) return null;
  return {
    profileRevision: positiveInteger(raw.profileRevision),
    renderedAt,
    lines,
    mastering: sanitizeMastering(raw.mastering),
    interactiveLatencyMs: Number.isFinite(raw.interactiveLatencyMs) ? Math.round(raw.interactiveLatencyMs) : null,
    interactiveMeasurement: raw.interactiveMeasurement?.boundary === 'browser-playing-segmented' &&
      ['synthesisLatencyMs', 'renderRequestLatencyMs', 'playbackStartupMs']
        .every((key) => Number.isFinite(raw.interactiveMeasurement[key]) && raw.interactiveMeasurement[key] >= 0) ? {
        boundary: 'browser-playing-segmented',
        renderRequestLatencyMs: Math.round(raw.interactiveMeasurement.renderRequestLatencyMs),
        playbackStartupMs: Math.round(raw.interactiveMeasurement.playbackStartupMs),
        synthesisLatencyMs: Math.max(0, Math.round(raw.interactiveMeasurement.synthesisLatencyMs)),
        modelRevision: trimTo(raw.interactiveMeasurement.modelRevision, MAX_REVISION) || null,
      } : null,
    similarityScore: Number.isFinite(raw.similarityScore) ? Number(raw.similarityScore.toFixed(3)) : null,
  };
};

const sanitizeSourceAssets = (raw) => Array.isArray(raw)
  ? raw.map((asset) => {
    const filename = trimTo(asset?.filename, 160);
    if (!SAFE_ASSET_BASENAME.test(filename)) return null;
    return {
      filename,
      sha256: /^[a-f0-9]{64}$/i.test(trimTo(asset?.sha256, 64)) ? trimTo(asset.sha256, 64).toLowerCase() : null,
      transcript: trimTo(asset?.transcript, 4000) || null,
      rightsConfirmedAt: trimTo(asset?.rightsConfirmedAt, 64) || null,
      performerConsentConfirmed: asset?.performerConsentConfirmed === true,
      licensePosture: trimTo(asset?.licensePosture, 160) || null,
    };
  }).filter(Boolean).slice(0, 24)
  : [];

/** Turn a raw DB JSON payload into the durable public profile shape. */
export function sanitizeVoiceProfile(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = trimTo(raw.id, 80);
  const universeId = trimTo(raw?.binding?.universeId, MAX_ID);
  const characterId = trimTo(raw?.binding?.characterId, MAX_ID);
  // Sample projects never register a synthesizer or a selectable TTS preset.
  const sample = raw.kind === 'sample' ? storedSampleSchema.safeParse(raw.sample) : null;
  if (sample && (!sample.success || raw.library !== true)) return null;
  const kind = sample ? 'sample' : VOICE_PROFILE_KINDS.has(raw.kind) ? raw.kind : 'preset';
  const engine = VOICE_PROFILE_ENGINES.has(raw.engine)
    ? raw.engine
    : (parsePresetVoiceId(raw.voiceId)?.engine || 'kokoro');

  if (!PROFILE_ID_RE.test(id) || (raw.library !== true && (!universeId || !characterId))) return null;

  const approvalStatus = raw?.approval?.status === 'approved'
    ? 'approved'
    : raw?.approval?.status === 'retired' ? 'retired' : 'draft';
  const createdAt = trimTo(raw.createdAt, 64) || timestamp();
  const updatedAt = trimTo(raw.updatedAt, 64) || createdAt;
  const voiceId = trimTo(raw.voiceId, MAX_ID) || `${engine}:${kind}`;

  return {
    id,
    version: positiveInteger(raw.version),
    binding: raw.library === true ? { universeId: null, characterId: null } : { universeId, characterId },
    library: raw.library === true,
    originProfileId: PROFILE_ID_RE.test(raw.originProfileId || '') ? raw.originProfileId : null,
    label: trimTo(raw.label, MAX_LABEL) || null,
    kind,
    engine: sample ? 'sample' : engine,
    ...(sample && { sample: sample.data }),
    voiceId,
    modelRevision: trimTo(raw.modelRevision, MAX_REVISION) || (engine === 'qwen3-tts' ? 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign' : 'configured-preset'),
    sourceAssets: sanitizeSourceAssets(raw.sourceAssets),
    inference: sanitizeInference(raw.inference),
    routes: sanitizeRoutes(raw.routes),
    delivery: sanitizeDelivery(raw.delivery),
    mastering: sanitizeMastering(raw.mastering),
    approval: {
      status: approvalStatus,
      approvedAt: approvalStatus === 'approved' ? trimTo(raw?.approval?.approvedAt, 64) || updatedAt : null,
      benchmarkRevision: positiveInteger(raw?.approval?.benchmarkRevision),
    },
    benchmark: sanitizeBenchmark(raw.benchmark),
    createdAt,
    updatedAt,
  };
}

const profileDirectory = (id) => join(PATHS.voiceProfiles, id);
const queueProfileWrite = createRecordWriteQueue();
const voiceProfileCopies = createFileWorkFence();

// Withdrawing a profile must see all completed copies and prevent new ones.
export const withVoiceProfileAssignment = voiceProfileCopies.run;

// Training reads the row and creates its output directory under the same
// queue as withdrawal, so a stale startup cannot recreate a deleted profile.
export function queueVoiceProfileLifecycle(id, work) {
  return queueProfileWrite(trimTo(id, 80), work);
}

export function profileArtifactDirectory(id) {
  if (!PROFILE_ID_RE.test(id || '')) {
    throw new ServerError('invalid voice profile id', { status: 400, code: 'VOICE_PROFILE_INVALID_ID' });
  }
  return profileDirectory(id);
}

export const persistVoiceProfile = async (profile, execute = query) => {
  const result = await execute(
    `INSERT INTO voice_profiles (id, universe_id, character_id, approval_status, data, created_at, updated_at)
     SELECT $1, $2, $3, $4, $5::jsonb, $6, $7
     WHERE $2::text IS NULL OR EXISTS (SELECT 1 FROM universes WHERE id = $2 AND deleted = FALSE FOR SHARE)`,
    [
      profile.id,
      profile.binding.universeId,
      profile.binding.characterId,
      profile.approval.status,
      toPgJson(profile),
      profile.createdAt,
      profile.updatedAt,
    ],
  );
  if (result?.rowCount === 0) throw new ServerError('Universe not found', { status: 404, code: 'NOT_FOUND' });
  return profile;
};

const persist = persistVoiceProfile;

export async function getVoiceProfile(id) {
  const profileId = trimTo(id, 80);
  if (!PROFILE_ID_RE.test(profileId)) return null;
  const { rows } = await query('SELECT data FROM voice_profiles WHERE id = $1', [profileId]);
  return sanitizeVoiceProfile(rows[0]?.data);
}

export async function getVoiceProfileRequired(id) {
  const profile = await getVoiceProfile(id);
  if (!profile) {
    throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
  }
  return profile;
}

/**
 * Rename any stored voice profile (sample project, library voice, or character snapshot) atomically.
 */
export async function renameVoiceProfile(id, { label } = {}) {
  const profileId = trimTo(id, 80);
  if (!PROFILE_ID_RE.test(profileId)) {
    throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
  }
  const cleanLabel = trimTo(label, MAX_LABEL);
  if (!cleanLabel) {
    throw new ServerError('Voice name is required', { status: 400, code: 'VOICE_PROFILE_INVALID_LABEL' });
  }
  return queueVoiceProfileLifecycle(profileId, () => withTransaction(async (client) => {
    const { rows } = await client.query('SELECT data FROM voice_profiles WHERE id = $1 FOR UPDATE', [profileId]);
    const current = sanitizeVoiceProfile(rows[0]?.data);
    if (!current) {
      throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
    }
    if (current.label === cleanLabel) return current;
    const next = sanitizeVoiceProfile({
      ...current,
      label: cleanLabel,
      version: current.version + 1,
      updatedAt: timestamp(),
    });
    await client.query(
      'UPDATE voice_profiles SET data = $2::jsonb, updated_at = $3 WHERE id = $1',
      [profileId, toPgJson(next), next.updatedAt],
    );
    return next;
  }));
}

/**
 * Withdraw a profile and the Voice Studio copies that name it as their origin.
 * Rendered dialogue audio already shipped in projects lives elsewhere.
 */
export async function deleteVoiceProfile(id) {
  const profileId = trimTo(id, 80);
  if (!PROFILE_ID_RE.test(profileId)) {
    throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
  }
  return voiceProfileCopies.exclusive(async () => {
    const { rows } = await query(
      `SELECT id FROM voice_profiles WHERE id = $1 OR data->>'originProfileId' = $1
       ORDER BY (id = $1), id`,
      [profileId],
    );
    const ids = rows.map(({ id: matchedId }) => matchedId);
    if (!ids.includes(profileId)) {
      throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
    }
    await withdrawVoiceProfiles(ids);
    return { id: profileId };
  });
}

export async function deleteVoiceProfilesForUniverse(universeId) {
  return voiceProfileCopies.exclusive(async () => {
    const { rows } = await query('SELECT id FROM voice_profiles WHERE universe_id = $1 ORDER BY id', [universeId]);
    await withdrawVoiceProfiles(rows.map(({ id }) => id), universeId);
  });
}

async function withdrawVoiceProfiles(ids, universeId) {
  if (!ids.length) return;
  const withdraw = async () => {
    // A promotion may have rebound a profile while withdrawal waited for its queue.
    let matchedIds = ids;
    if (universeId !== undefined) {
      const { rows } = await query(
        'SELECT id FROM voice_profiles WHERE universe_id = $1 AND id = ANY($2::text[]) ORDER BY id', [universeId, ids],
      );
      matchedIds = rows.map(({ id }) => id);
      if (!matchedIds.length) return;
    }
    const directories = matchedIds.map(profileArtifactDirectory);
    const { cancelActiveJobsForProfile } = await import('./fineTuning.js');
    // Drain sidecar writes before acquiring a backup lease they may also need.
    for (const id of matchedIds) await cancelActiveJobsForProfile(id);
    await withBackupAssetPublication(() => withTransaction(async (client) => {
      // Lock out late render writers before finding and deleting provenance.
      await client.query('DELETE FROM voice_profiles WHERE id = ANY($1::text[])', [matchedIds]);
      await client.query('DELETE FROM voice_profile_renders WHERE profile_id = ANY($1::text[])', [matchedIds]);
      // The audit trigger just copied the transcript and consent record; withdrawal erases it too.
      await client.query(
        "DELETE FROM record_audit WHERE table_name = 'voice_profiles' AND record_id = ANY($1::text[])", [matchedIds],
      );
      // Keep the rows retryable when cleanup fails partway through.
      for (const directory of directories) await rm(directory, { recursive: true, force: true });
    }));
    for (const id of matchedIds) console.log(`🗑️ voice profile deleted: ${id}`);
  };
  const runWithdrawal = ids.reduceRight(
    (work, id) => () => queueVoiceProfileLifecycle(id, work),
    withdraw,
  );
  await runWithdrawal();
}

export async function listVoiceProfiles({ universeId, characterId } = {}) {
  const clauses = [];
  const params = [];
  const universe = trimTo(universeId, MAX_ID);
  const character = trimTo(characterId, MAX_ID);
  if (universe) { params.push(universe); clauses.push(`universe_id = $${params.length}`); }
  if (character) { params.push(character); clauses.push(`character_id = $${params.length}`); }
  const { rows } = await query(
    `SELECT data FROM voice_profiles ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
     ORDER BY updated_at DESC, id DESC`,
    params,
  );
  return rows.map((row) => sanitizeVoiceProfile(row.data)).filter(Boolean);
}

/** Bounded metadata only; transcripts and training assets load with one selected profile. */
export async function listStudioProfiles({ limit = 30, cursor } = {}) {
  let before = null;
  if (cursor) {
    const [at, id] = decodeKeysetCursor(cursor, { arity: 2, validators: [isIsoTimestamp, (part) => PROFILE_ID_RE.test(part)] });
    before = { at, id };
  }
  const filter = "(data->>'library' = 'true' OR approval_status = 'approved')";
  const [page, count] = await Promise.all([
    query(`SELECT id, data->>'label' AS label, data->>'voiceId' AS "voiceId", data->>'engine' AS engine,
      (data->>'library' = 'true') AS library,
      (data#>>'{sourceAssets,0,sha256}' IS NOT NULL AND CASE WHEN data->>'kind' = 'sample'
        THEN data->>'library' = 'true' AND (data#>>'{sample,frames}')::int >= 48000
        ELSE approval_status = 'approved' AND data#>>'{routes,studio,enabled}' = 'true'
          AND (data#>>'{sourceAssets,0,performerConsentConfirmed}' = 'true'
            OR data#>>'{sourceAssets,0,licensePosture}' = 'generated-original-voice') END) AS "canReference",
      to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "updatedAt"
      FROM voice_profiles WHERE ${filter}
      ${before ? 'AND (updated_at, id) < ($2::timestamptz, $3)' : ''}
      ORDER BY updated_at DESC, id DESC LIMIT $1`, before ? [limit + 1, before.at, before.id] : [limit + 1]),
    query(`SELECT count(*)::int AS total FROM voice_profiles WHERE ${filter}`),
  ]);
  const items = page.rows.slice(0, limit);
  const last = items.at(-1);
  return { items, total: count.rows[0].total, nextCursor: page.rows.length > limit
    ? encodeKeysetCursor([last.updatedAt, last.id]) : null };
}

async function getBoundPresetProfile(universeId, characterId) {
  const { rows } = await query(
    `SELECT data FROM voice_profiles
     WHERE universe_id = $1 AND character_id = $2 AND data->>'kind' = 'preset'
     ORDER BY (approval_status = 'approved') DESC, updated_at DESC, id DESC LIMIT 1`,
    [universeId, characterId],
  );
  return sanitizeVoiceProfile(rows[0]?.data);
}

// Read existing targets under the withdrawal queue. A single conditional SQL
// update retires siblings without ever copying a stale sibling row back to disk.
async function promoteAtomically(profileId, buildProfile) {
  const id = profileId ?? randomUUID();
  return queueVoiceProfileLifecycle(id, async () => {
    const current = profileId == null ? null : await getVoiceProfileRequired(id);
    if (current?.kind === 'sample') throw new ServerError('Audio samples cannot be promoted to a speech engine.', { status: 409 });
    const next = await buildProfile(current, current?.id ?? id);
    const { universeId, characterId } = next.binding;
    return withTransaction(async (client) => {
      if (current && current.binding.universeId !== universeId) {
        const { rows } = await client.query('SELECT id FROM universes WHERE id = $1 AND deleted = FALSE FOR SHARE', [universeId]);
        if (!rows.length) throw new ServerError('Universe not found', { status: 404, code: 'NOT_FOUND' });
      }
      await client.query(
        `UPDATE voice_profiles SET approval_status = 'retired', updated_at = $4::text::timestamptz,
           data = jsonb_set(data || jsonb_build_object('updatedAt', $4::text), '{approval}',
             COALESCE(NULLIF(data->'approval', 'null'::jsonb), '{}'::jsonb) || '{"status":"retired","approvedAt":null}'::jsonb)
         WHERE universe_id = $1 AND character_id = $2 AND approval_status = 'approved' AND id != $3`,
        [universeId, characterId, next.id, next.updatedAt],
      );
      if (!current) {
        await persist(next, client.query.bind(client));
        await mkdir(profileDirectory(next.id), { recursive: true, mode: 0o700 });
        return next;
      }
      const { rows } = await client.query(
        `UPDATE voice_profiles SET universe_id = $2, character_id = $3, approval_status = $4,
           data = $5::jsonb, updated_at = $6 WHERE id = $1 RETURNING id`,
        [next.id, universeId, characterId, next.approval.status, toPgJson(next), next.updatedAt],
      );
      if (!rows.length) {
        throw new ServerError('Voice profile not found', { status: 404, code: 'VOICE_PROFILE_NOT_FOUND' });
      }
      return next;
    });
  });
}

/**
 * Give a profile to another character, for a universe merge. A character speaks with one approved
 * voice, so where the receiver has one already, this one is retired and stays in its list.
 */
export function moveVoiceProfile(id, { universeId, characterId }) {
  return queueVoiceProfileLifecycle(id, async () => {
    const current = await getVoiceProfileRequired(id);
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        "SELECT 1 FROM voice_profiles WHERE universe_id = $1 AND character_id = $2 AND approval_status = 'approved' AND id <> $3",
        [universeId, characterId, id],
      );
      const next = sanitizeVoiceProfile({
        ...current,
        binding: { universeId, characterId },
        ...(rows.length && current.approval.status === 'approved' ? { approval: { ...current.approval, status: 'retired' } } : {}),
        updatedAt: timestamp(),
      });
      await client.query(
        `UPDATE voice_profiles SET universe_id = $2, character_id = $3, approval_status = $4, data = $5::jsonb, updated_at = $6
         WHERE id = $1`,
        [id, universeId, characterId, next.approval.status, toPgJson(next), next.updatedAt],
      );
      return next;
    });
  });
}

/**
 * Create a candidate Voice Design profile without changing the approved character voice.
 */
export async function createVoiceDesignCandidate({
  universeId,
  characterId,
  characterName = '',
  instructions = '',
  seed = 42,
  modelId = 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
  delivery: _delivery = DEFAULT_DELIVERY,
  rate = 1.0,
} = {}) {
  const universe = trimTo(universeId, MAX_ID);
  const character = trimTo(characterId, MAX_ID);
  if (!universe || !character) {
    throw new ServerError('universeId and characterId are required', { status: 400 });
  }

  const profileId = randomUUID();
  const now = timestamp();
  const next = sanitizeVoiceProfile({
    id: profileId,
    version: 1,
    binding: { universeId: universe, characterId: character },
    label: trimTo(characterName, MAX_LABEL) || null,
    kind: 'designed',
    engine: 'qwen3-tts',
    voiceId: `qwen3:design-${profileId.slice(0, 8)}`,
    modelRevision: trimTo(modelId, MAX_REVISION) || 'Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
    sourceAssets: [],
    inference: {
      seed: Number.isInteger(seed) ? seed : 42,
      instructions: trimTo(instructions, 2000),
      rate: boundedNumber(rate, 0.25, 4, 1.0),
      modelId,
    },
    routes: { studio: { enabled: true }, interactive: { enabled: false, maxFirstAudioMs: 900 } },
    delivery: { ...DEFAULT_DELIVERY, rate: boundedNumber(rate, 0.25, 4, 1.0) },
    mastering: DEFAULT_MASTERING,
    approval: {
      status: 'draft',
      approvedAt: null,
      benchmarkRevision: 1,
    },
    benchmark: null,
    createdAt: now,
    updatedAt: now,
  });

  return withBackupAssetPublication(async () => {
    const directory = profileDirectory(profileId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      return await persist(next);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  });
}

/**
 * Create a candidate Consented Cloned profile with source audio and confirmed consent.
 */
export async function createClonedVoiceCandidate({
  universeId,
  characterId,
  characterName = '',
  audioBuffer,
  filename,
  transcript = '',
  performerConsentConfirmed = false,
  licensePosture = 'consented-performance',
  modelId = 'Qwen/Qwen3-TTS-12Hz-1.7B-Base',
  rate = 1.0,
} = {}) {
  const universe = trimTo(universeId, MAX_ID);
  const character = trimTo(characterId, MAX_ID);
  const cleanFilename = trimTo(filename, 160);

  if (!universe || !character) {
    throw new ServerError('universeId and characterId are required', { status: 400 });
  }
  if (!audioBuffer || !Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw new ServerError('Audio recording buffer is required for cloning', { status: 400 });
  }
  if (!SAFE_ASSET_BASENAME.test(cleanFilename)) {
    throw new ServerError('Invalid audio asset filename', { status: 400 });
  }
  if (performerConsentConfirmed !== true) {
    throw new ServerError('Voice cloning requires explicit performer consent confirmation', {
      status: 400,
      code: 'CONSENT_REQUIRED',
    });
  }

  const profileId = randomUUID();
  const profileDir = profileDirectory(profileId);
  const sourceDir = join(profileDir, 'source');
  const safePath = join(sourceDir, cleanFilename);

  const sha256 = createHash('sha256').update(audioBuffer).digest('hex');
  const now = timestamp();

  const sourceAssets = [{
    filename: cleanFilename,
    sha256,
    transcript: trimTo(transcript, 4000) || null,
    rightsConfirmedAt: now,
    performerConsentConfirmed: true,
    licensePosture: trimTo(licensePosture, 160) || 'consented-performance',
  }];

  const next = sanitizeVoiceProfile({
    id: profileId,
    version: 1,
    binding: { universeId: universe, characterId: character },
    label: trimTo(characterName, MAX_LABEL) || null,
    kind: 'cloned',
    engine: 'qwen3-tts',
    voiceId: `qwen3:clone-${profileId.slice(0, 8)}`,
    modelRevision: trimTo(modelId, MAX_REVISION) || 'Qwen/Qwen3-TTS-12Hz-1.7B-Base',
    sourceAssets,
    inference: {
      seed: 42,
      instructions: null,
      rate: boundedNumber(rate, 0.25, 4, 1.0),
      modelId,
    },
    routes: { studio: { enabled: true }, interactive: { enabled: false, maxFirstAudioMs: 900 } },
    delivery: { ...DEFAULT_DELIVERY, rate: boundedNumber(rate, 0.25, 4, 1.0) },
    mastering: DEFAULT_MASTERING,
    approval: {
      status: 'draft',
      approvedAt: null,
      benchmarkRevision: 1,
    },
    benchmark: null,
    createdAt: now,
    updatedAt: now,
  });

  // The source recording and the row that names it publish under one lease, so
  // a snapshot never carries a candidate whose consented recording it lacks (#9982).
  return withBackupAssetPublication(async () => {
    try {
      // Biometric source audio stays owner-only, like the directories holding it.
      await mkdir(sourceDir, { recursive: true, mode: 0o700 });
      await writeFileGuarded(safePath, audioBuffer, { mode: 0o600 });
      return await persist(next);
    } catch (error) {
      try {
        await rm(profileDir, { recursive: true, force: true });
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Voice clone upload and cleanup failed', { cause: error });
      }
      throw error;
    }
  });
}

/**
 * Promote a fine-tuned checkpoint artifact into an approved voice profile.
 */
export function promoteFineTunedProfile({ profileId, ...details } = {}, resolveCheckpoint = () => details) {
  return promoteAtomically(profileId, async (current, id) => {
    const { universeId, characterId, checkpointPath, modelRevision, step = 100 } = await resolveCheckpoint();
    const now = timestamp();
    return sanitizeVoiceProfile({
      ...current,
      id,
      version: current ? current.version + 1 : 1,
      // The profile can have moved to another universe since its training began.
      binding: current?.binding ?? { universeId, characterId },
      label: current?.label || null,
      kind: 'fine-tuned',
      engine: 'qwen3-tts',
      voiceId: `qwen3:fine-tuned-step-${step}`,
      modelRevision: trimTo(modelRevision, MAX_REVISION) || `qwen3-tts:checkpoint-${step}`,
      inference: {
        ...current?.inference,
        checkpointPath,
      },
      routes: { studio: { enabled: true }, interactive: { enabled: false, maxFirstAudioMs: 900 } },
      delivery: current?.delivery || DEFAULT_DELIVERY,
      mastering: current?.mastering || DEFAULT_MASTERING,
      approval: {
        status: 'approved',
        approvedAt: now,
        benchmarkRevision: current ? current.approval.benchmarkRevision + 1 : 1,
      },
      benchmark: null,
      createdAt: current?.createdAt || now,
      updatedAt: now,
    });
  });
}

/**
 * Explicitly promote any draft or candidate profile to approved status.
 */
export async function promoteVoiceProfile(profileId, { routes = null } = {}) {
  return promoteAtomically(trimTo(profileId, 80), (current) => {
    const now = timestamp();

    const nextRoutes = routes ? sanitizeRoutes(routes) : {
      studio: { enabled: true },
      interactive: {
        enabled: current.routes.interactive?.enabled === true,
        maxFirstAudioMs: current.routes.interactive?.maxFirstAudioMs || 900,
      },
    };

    return sanitizeVoiceProfile({
      ...current,
      version: current.approval.status === 'approved' ? current.version : current.version + 1,
      routes: nextRoutes,
      approval: {
        status: 'approved',
        approvedAt: now,
        benchmarkRevision: current.approval.benchmarkRevision || 1,
      },
      updatedAt: now,
    });
  });
}

/**
 * Explicitly promote a selected Kokoro/Piper preset to the local character binding.
 */
export async function promotePresetProfile({
  universeId,
  characterId,
  characterName = '',
  voiceId,
  modelRevision = 'configured-preset',
  delivery = DEFAULT_DELIVERY,
} = {}) {
  const universe = trimTo(universeId, MAX_ID);
  const character = trimTo(characterId, MAX_ID);
  const preset = parsePresetVoiceId(voiceId);
  if (!universe || !character || !preset || preset.engine === 'auk') {
    throw new ServerError('A universe, character, and valid preset are required', {
      status: 400,
      code: 'VOICE_PROFILE_INVALID_PRESET',
    });
  }
  const presetProfile = await getBoundPresetProfile(universe, character);
  return promoteAtomically(presetProfile?.id, (current, profileId) => {
    if (current && current.kind !== 'preset') {
      throw new ServerError('Selected preset changed during promotion. Retry selecting the preset.', { status: 409 });
    }
    const samePreset = current?.voiceId === preset.voiceId;
    const now = timestamp();
    return sanitizeVoiceProfile({
      ...current,
      id: profileId,
      version: current ? (samePreset ? current.version : current.version + 1) : 1,
      binding: { universeId: universe, characterId: character },
      label: trimTo(characterName, MAX_LABEL) || current?.label || null,
      kind: 'preset',
      sourceAssets: samePreset ? current?.sourceAssets : [],
      inference: samePreset ? current?.inference : {},
      originProfileId: samePreset ? current?.originProfileId : null,
      engine: preset.engine,
      voiceId: preset.voiceId,
      modelRevision: trimTo(modelRevision, MAX_REVISION) || 'configured-preset',
      routes: current?.routes || { studio: { enabled: true }, interactive: { enabled: true, maxFirstAudioMs: 900 } },
      delivery: current?.delivery || delivery,
      mastering: current?.mastering || DEFAULT_MASTERING,
      approval: {
        status: 'approved',
        approvedAt: now,
        benchmarkRevision: current ? (samePreset ? current.approval.benchmarkRevision : current.approval.benchmarkRevision + 1) : 1,
      },
      benchmark: samePreset ? current?.benchmark : null,
      createdAt: current?.createdAt || now,
      updatedAt: now,
    });
  });
}

export async function saveProfileBenchmark(profile, benchmark, { interactive } = {}) {
  const cleanBenchmark = sanitizeBenchmark(benchmark);
  // Patch only the measured fields in one DB statement. A concurrent profile
  // revision change invalidates the evidence instead of qualifying new audio
  // against an old render or overwriting another writer's profile changes.
  // Each workflow supplies only its own fields: a playback receipt must not
  // erase fixed-script renders produced while the operator was playing it.
  const benchmarkPatch = Object.fromEntries(Object.entries(cleanBenchmark || {})
    .filter(([key]) => Object.hasOwn(benchmark, key)));
  const patch = { benchmark: benchmarkPatch, updatedAt: timestamp() };
  const route = interactive ? sanitizeRoutes({ interactive }).interactive : null;
  const { rows } = await query(
    `UPDATE voice_profiles SET
       data = jsonb_set(
         CASE WHEN $4::jsonb IS NULL THEN data || $2::jsonb
         ELSE jsonb_set(data || $2::jsonb, '{routes}',
           COALESCE(data->'routes', '{}'::jsonb) || jsonb_build_object('interactive', $4::jsonb)) END,
         '{benchmark}', COALESCE(NULLIF(data->'benchmark', 'null'::jsonb), '{}'::jsonb) || ($2::jsonb->'benchmark')),
       updated_at = $5
     WHERE id = $1 AND (data->>'version')::int = $3
     RETURNING data`,
    [profile.id, toPgJson(patch), profile.version, route ? toPgJson(route) : null, patch.updatedAt],
  );
  if (!rows.length) {
    throw new ServerError('Voice profile changed during benchmarking; run the benchmark again', {
      status: 409, code: 'VOICE_PROFILE_BENCHMARK_STALE',
    });
  }
  return sanitizeVoiceProfile(rows[0].data);
}

/**
 * Record line-level provenance in database.
 */
export async function recordVoiceProfileRender({
  issueId,
  lineId,
  audioFilename,
  latencyMs,
  durationMs,
  provenance,
} = {}) {
  const issue = trimTo(issueId, MAX_RENDER_ID);
  const line = trimTo(lineId, MAX_RENDER_ID);
  const filename = trimTo(audioFilename, 500);
  const profileId = trimTo(provenance?.profileId, 80);
  const profileRevision = positiveInteger(provenance?.profileRevision, 0);
  const engine = VOICE_PROFILE_ENGINES.has(provenance?.engine) ? provenance.engine : null;
  if (!issue || !line || !filename || !PROFILE_ID_RE.test(profileId) || !profileRevision || !engine) {
    throw new ServerError('Invalid local voice render provenance', {
      status: 400,
      code: 'VOICE_PROFILE_INVALID_RENDER_PROVENANCE',
    });
  }
  const now = timestamp();
  const data = {
    profileId,
    profileRevision,
    engine,
    modelRevision: trimTo(provenance?.modelRevision, MAX_REVISION) || null,
    effectiveControls: {
      rate: Number.isFinite(provenance?.effectiveControls?.rate) ? provenance.effectiveControls.rate : null,
    },
    mastering: sanitizeMastering(provenance?.mastering),
    timing: {
      latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : null,
      durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : null,
    },
    audioFilename: filename,
    recordedAt: now,
  };
  await query(
    `INSERT INTO voice_profile_renders (issue_id, line_id, profile_id, profile_revision, data, created_at, updated_at)
     SELECT $1, $2, profile.id, $4, $5::jsonb, $6, $7
     FROM (SELECT id FROM voice_profiles WHERE id = $3 FOR KEY SHARE) AS profile
     ON CONFLICT (issue_id, line_id) DO UPDATE SET
       profile_id = EXCLUDED.profile_id,
       profile_revision = EXCLUDED.profile_revision,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at`,
    [issue, line, profileId, profileRevision, toPgJson(data), now, now],
  );
}

export async function clearVoiceProfileRender({ issueId, lineId } = {}) {
  const issue = trimTo(issueId, MAX_RENDER_ID);
  const line = trimTo(lineId, MAX_RENDER_ID);
  if (!issue || !line) return;
  await query('DELETE FROM voice_profile_renders WHERE issue_id = $1 AND line_id = $2', [issue, line]);
}

const assertRoute = (route) => {
  if (!VOICE_PROFILE_ROUTES.has(route)) {
    throw new ServerError('Unsupported voice profile route', { status: 400, code: 'VOICE_PROFILE_INVALID_ROUTE' });
  }
};

export async function getProfileForSynthesis(id, route = 'studio') {
  assertRoute(route);
  const profile = await getVoiceProfileRequired(id);
  if (profile.approval.status !== 'approved') {
    throw new ServerError('Voice profile is not approved', { status: 409, code: 'VOICE_PROFILE_UNAPPROVED' });
  }
  if (profile.routes[route]?.enabled !== true) {
    throw new ServerError(`Voice profile is not enabled for ${route}`, {
      status: 409,
      code: 'VOICE_PROFILE_ROUTE_DISABLED',
    });
  }
  return profile;
}

export async function resolveCharacterVoice({
  universeId,
  characterId,
  characterVoiceId = null,
  route = 'studio',
} = {}) {
  assertRoute(route);
  const universe = trimTo(universeId, MAX_ID);
  const character = trimTo(characterId, MAX_ID);
  let unavailableProfile = null;
  if (universe && character) {
    const profiles = await listVoiceProfiles({ universeId: universe, characterId: character });
    const profile = profiles.find((item) =>
      item.approval.status === 'approved' && item.routes[route]?.enabled === true,
    );
    if (profile) {
      return {
        source: 'profile',
        profileId: profile.id,
        profileRevision: profile.version,
        voiceId: profile.voiceId,
        degraded: false,
        warning: null,
      };
    }
    unavailableProfile = profiles.find((item) => item.approval.status === 'approved') || null;
  }
  const preset = parsePresetVoiceId(characterVoiceId);
  const legacyVoice = trimTo(characterVoiceId, MAX_ID);
  if (preset || legacyVoice) {
    return {
      source: 'character-preset',
      profileId: null,
      profileRevision: null,
      voiceId: preset?.voiceId || legacyVoice,
      degraded: Boolean(unavailableProfile),
      warning: unavailableProfile
        ? `The approved local voice profile is unavailable for ${route}; using the portable character preset.`
        : null,
    };
  }
  return {
    source: 'project-default',
    profileId: null,
    profileRevision: null,
    voiceId: null,
    degraded: true,
    warning: unavailableProfile
      ? `The approved local voice profile is unavailable for ${route} and has no portable character preset; using the project default.`
      : 'No approved local voice profile or character preset is available; using the project default.',
  };
}

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, access, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let voiceProfilesRoot = '';
const queryMock = vi.fn();

const runTransaction = vi.fn();
vi.mock('../../lib/db.js', () => ({
  query: (...args) => queryMock(...args),
  withTransaction: fn => runTransaction(fn),
}));
vi.mock('../../lib/paths.js', async () => {
  const actual = await vi.importActual('../../lib/paths.js');
  return { ...actual, PATHS: { ...actual.PATHS, get voiceProfiles() { return voiceProfilesRoot; } } };
});

const {
  parsePresetVoiceId,
  sanitizeVoiceProfile,
  renameVoiceProfile,
  promotePresetProfile,
  promoteVoiceProfile,
  createVoiceDesignCandidate,
  createClonedVoiceCandidate,
  deleteVoiceProfile,
  promoteFineTunedProfile,
  moveVoiceProfile,
  resolveCharacterVoice,
  getProfileForSynthesis,
  profileArtifactDirectory,
  recordVoiceProfileRender,
  saveProfileBenchmark,
} = await import('./profiles.js');

const PROFILE = {
  id: 'voice-profile-1',
  version: 2,
  binding: { universeId: 'universe-1', characterId: 'character-1' },
  label: 'Example Character',
  kind: 'preset',
  engine: 'kokoro',
  voiceId: 'kokoro:af_heart',
  modelRevision: 'kokoro-test:q8',
  routes: { studio: { enabled: true }, interactive: { enabled: false } },
  delivery: { rate: 0.9, pitchSemitones: null, formantSemitones: null },
  mastering: { chain: ['preset-output:unprocessed'] },
  approval: { status: 'approved', approvedAt: '2026-08-29T00:00:00.000Z', benchmarkRevision: 2 },
  createdAt: '2026-08-29T00:00:00.000Z',
  updatedAt: '2026-08-29T00:00:00.000Z',
};

beforeEach(async () => {
  voiceProfilesRoot = await mkdtemp(join(tmpdir(), 'portos-voice-profiles-'));
  queryMock.mockReset();
  runTransaction.mockReset().mockImplementation(fn => fn({ query: queryMock }));
});

afterEach(async () => {
  await rm(voiceProfilesRoot, { recursive: true, force: true });
});

describe('voice profile contract', () => {
  it('accepts namespaced preset engines including qwen3', () => {
    expect(parsePresetVoiceId('kokoro:af_heart')).toEqual({
      engine: 'kokoro', voice: 'af_heart', voiceId: 'kokoro:af_heart',
    });
    expect(parsePresetVoiceId('piper:en_GB-jenny_dioco-medium')).toMatchObject({ engine: 'piper' });
    expect(parsePresetVoiceId('qwen3:warm-narrator')).toEqual({
      engine: 'qwen3-tts', voice: 'warm-narrator', voiceId: 'qwen3-tts:warm-narrator',
    });
    expect(parsePresetVoiceId('unknown-engine:foo')).toBeNull();
    expect(parsePresetVoiceId('af_heart')).toBeNull();
  });

  it('keeps local binding data valid while rejecting path-like profile ids', () => {
    expect(sanitizeVoiceProfile(PROFILE)).toMatchObject({
      id: 'voice-profile-1',
      binding: { universeId: 'universe-1', characterId: 'character-1' },
      routes: { studio: { enabled: true }, interactive: { enabled: false } },
      delivery: { rate: 0.9, pitchSemitones: null, formantSemitones: null },
    });
    expect(sanitizeVoiceProfile({ ...PROFILE, id: '../outside' })).toBeNull();
    expect(sanitizeVoiceProfile({
      ...PROFILE,
      sourceAssets: [
        { filename: 'approved-reference.wav', sha256: 'A'.repeat(64) },
        { filename: '../outside.wav', sha256: 'b'.repeat(64) },
      ],
    }).sourceAssets).toEqual([{
      filename: 'approved-reference.wav', sha256: 'a'.repeat(64), transcript: null, rightsConfirmedAt: null, performerConsentConfirmed: false, licensePosture: null,
    }]);
    expect(() => profileArtifactDirectory('../outside')).toThrow(/invalid voice profile/i);
  });

  it('promotes a preset into a DB-primary local profile and creates its managed directory', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const profile = await promotePresetProfile({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      voiceId: 'kokoro:af_heart',
      modelRevision: 'kokoro-test:q8',
    });
    expect(profile).toMatchObject({
      version: 1,
      voiceId: 'kokoro:af_heart',
      approval: { status: 'approved', benchmarkRevision: 1 },
      routes: { studio: { enabled: true }, interactive: { enabled: true } },
      delivery: { rate: 1, pitchSemitones: null, formantSemitones: null },
    });
    const { stat } = await import('node:fs/promises');
    expect((await stat(profileArtifactDirectory(profile.id))).isDirectory()).toBe(true);
    expect(queryMock.mock.calls.at(-1)[0]).toContain('INSERT INTO voice_profiles');
  });

  it('requires an auditioned AuK profile and clears its reference when switching to a preset', async () => {
    await expect(promotePresetProfile({ universeId: 'universe-1', characterId: 'character-1', voiceId: 'auk:invented' }))
      .rejects.toMatchObject({ code: 'VOICE_PROFILE_INVALID_PRESET' });
    expect(queryMock).not.toHaveBeenCalled();
    queryMock.mockResolvedValue({ rows: [{ data: {
      ...PROFILE, engine: 'auk', voiceId: 'auk:voice-profile-1', kind: 'preset', originProfileId: 'library-1',
      sourceAssets: [{ filename: 'reference.wav', transcript: 'Hello.' }], inference: { instructions: 'Old voice' },
    } }] });
    const replacement = await promotePresetProfile({ universeId: 'universe-1', characterId: 'character-1', voiceId: 'piper:example' });
    expect(replacement).toMatchObject({ engine: 'piper', sourceAssets: [], originProfileId: null, inference: { instructions: null } });
  });

  describe('preset promotion never overwrites other voice kinds', () => {
    const clone = {
      ...PROFILE, id: 'clone-1', kind: 'cloned', engine: 'qwen3-tts', voiceId: 'qwen3-tts:clone-1',
      sourceAssets: [{ filename: 'ref.wav', sha256: 'a'.repeat(64), transcript: 'Hello.', performerConsentConfirmed: true }],
    };
    const args = { universeId: 'universe-1', characterId: 'character-1', voiceId: 'piper:example' };
    const writes = () => queryMock.mock.calls.filter(([sql]) => /INSERT INTO voice_profiles/.test(sql)).map(([, a]) => JSON.parse(a[4]));
    const useRows = (rows) => queryMock.mockImplementation(async (sql, args) => {
      if (/data->>'kind' = 'preset'/.test(sql)) return { rows: rows.filter(r => r.kind === 'preset').map(data => ({ data })) };
      if (sql.includes("SET approval_status = 'retired'")) {
        for (const row of rows.filter(r => r.approval.status === 'approved' && r.id !== args[2])) {
          row.approval = { ...row.approval, status: 'retired' };
        }
      }
      return { rows: rows.map(data => ({ data })) };
    });

    it('leaves a draft clone untouched and adds a separate preset row', async () => {
      const draft = { ...clone, approval: { status: 'draft', approvedAt: null, benchmarkRevision: 1 } };
      useRows([draft]);
      const preset = await promotePresetProfile(args);
      expect(preset.id).not.toBe('clone-1');
      expect(writes().map((w) => w.id)).toEqual([preset.id]);
    });

    it('retires an approved clone with its fields intact', async () => {
      const approved = structuredClone(clone);
      useRows([approved]);
      const preset = await promotePresetProfile(args);
      expect(preset.id).not.toBe('clone-1');
      expect(approved).toMatchObject({ kind: 'cloned', approval: { status: 'retired' } });
      expect(approved.sourceAssets).toHaveLength(1);
    });

    it('re-promoting the same preset updates the preset row in place', async () => {
      const existing = { ...PROFILE, id: 'preset-1', kind: 'preset', engine: 'piper', voiceId: 'piper:example', version: 4 };
      useRows([existing]);
      const again = await promotePresetProfile(args);
      expect(again).toMatchObject({ id: 'preset-1', version: 4 });
    });

    it('keeps the approved voice when persisting the new profile fails', async () => {
      useRows([clone]);
      const committed = [];
      runTransaction.mockImplementation(async fn => {
        const statements = [];
        const result = await fn({ query: async sql => {
          if (sql.includes('INSERT INTO voice_profiles')) throw new Error('db down');
          statements.push(sql);
        } });
        committed.push(...statements);
        return result;
      });
      await expect(promotePresetProfile(args)).rejects.toThrow('db down');
      expect(committed).toEqual([]);
      expect(clone.approval.status).toBe('approved');
    });
  });

  it('creates voice design candidate profile as draft without altering approved profile', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const candidate = await createVoiceDesignCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      instructions: 'warm low alto, measured delivery',
      seed: 12345,
      rate: 1.1,
    });
    expect(candidate).toMatchObject({
      kind: 'designed',
      engine: 'qwen3-tts',
      approval: { status: 'draft', approvedAt: null },
      inference: {
        instructions: 'warm low alto, measured delivery',
        seed: 12345,
        rate: 1.1,
      },
    });
  });

  it('creates consented cloned profile with audio asset hash and validates consent requirement', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const audioBuffer = Buffer.from('RIFFmockwavheaderdata');

    // Missing consent must throw
    await expect(createClonedVoiceCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      audioBuffer,
      filename: 'sample.wav',
      performerConsentConfirmed: false,
    })).rejects.toThrow(/consent/i);

    const candidate = await createClonedVoiceCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      audioBuffer,
      filename: 'sample.wav',
      transcript: 'Spoken line here.',
      performerConsentConfirmed: true,
      licensePosture: 'consented-performance',
    });

    expect(candidate).toMatchObject({
      kind: 'cloned',
      engine: 'qwen3-tts',
      approval: { status: 'draft' },
      sourceAssets: [{
        filename: 'sample.wav',
        transcript: 'Spoken line here.',
        performerConsentConfirmed: true,
        licensePosture: 'consented-performance',
      }],
    });
    expect(candidate.sourceAssets[0].sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it.skipIf(process.platform === 'win32')('keeps cloned biometric source recordings and their directories owner-only', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const candidate = await createClonedVoiceCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      audioBuffer: Buffer.from('RIFFmockwavheaderdata'),
      filename: 'sample.wav',
      performerConsentConfirmed: true,
      licensePosture: 'consented-performance',
    });

    const profileDir = profileArtifactDirectory(candidate.id);
    const mode = async path => (await stat(path)).mode & 0o777;
    expect(await mode(profileDir)).toBe(0o700);
    expect(await mode(join(profileDir, 'source'))).toBe(0o700);
    expect(await mode(join(profileDir, 'source', 'sample.wav'))).toBe(0o600);
  });

  it('removes failed clone uploads before returning the database error', async () => {
    const originalError = new Error('Clone insert failed');
    const existingDir = join(voiceProfilesRoot, 'existing-profile');
    await mkdir(existingDir);
    let failedProfileDir;
    queryMock.mockImplementationOnce(async (_sql, [id]) => {
      failedProfileDir = profileArtifactDirectory(id);
      await access(join(failedProfileDir, 'source', 'sample.wav'));
      throw originalError;
    });

    await expect(createClonedVoiceCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      audioBuffer: Buffer.from('RIFFmockwavheaderdata'),
      filename: 'sample.wav',
      performerConsentConfirmed: true,
    })).rejects.toBe(originalError);

    await expect(access(failedProfileDir)).rejects.toMatchObject({ code: 'ENOENT' });
    await access(existingDir);
  });

  it('deletes a cloned profile row and its source directory, and refuses a missing id', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    const candidate = await createClonedVoiceCandidate({
      universeId: 'universe-1',
      characterId: 'character-1',
      characterName: 'Example Character',
      audioBuffer: Buffer.from('RIFFmockwavheaderdata'),
      filename: 'sample.wav',
      transcript: 'Fake transcript.',
      performerConsentConfirmed: true,
    });
    const dir = profileArtifactDirectory(candidate.id);
    await access(dir);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    queryMock.mockResolvedValueOnce({ rows: [{ id: candidate.id }] }).mockResolvedValue({ rows: [] });
    await expect(deleteVoiceProfile(candidate.id)).resolves.toEqual({ id: candidate.id });
    expect(queryMock).toHaveBeenCalledWith(expect.stringMatching(/DELETE FROM voice_profiles/), [[candidate.id]]);
    await expect(access(dir)).rejects.toThrow();
    const logged = logSpy.mock.calls.flat().join(' ');
    expect(logged).toContain(candidate.id);
    expect(logged).not.toMatch(/Fake transcript|sample\.wav/);
    logSpy.mockRestore();

    // Missing row: 404, and a sibling's directory is untouched.
    const sibling = profileArtifactDirectory('voice-profile-sibling');
    await mkdir(sibling, { recursive: true });
    queryMock.mockResolvedValueOnce({ rows: [] });
    await expect(deleteVoiceProfile('voice-profile-other')).rejects.toMatchObject({ status: 404 });
    await expect(deleteVoiceProfile('../etc')).rejects.toMatchObject({ status: 404 });
    await access(sibling);
  });

  it('promotes fine-tuned checkpoint into an approved profile', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const profile = await promoteFineTunedProfile({
      universeId: 'universe-1',
      characterId: 'character-1',
      checkpointPath: '/path/to/checkpoint-100.safetensors',
      checkpointId: 'checkpoint-100',
      step: 100,
    });

    expect(profile).toMatchObject({
      kind: 'fine-tuned',
      engine: 'qwen3-tts',
      approval: { status: 'approved' },
      modelRevision: 'qwen3-tts:checkpoint-100',
      inference: {
        checkpointPath: '/path/to/checkpoint-100.safetensors',
      },
    });
  });

  it('gives a profile to the kept character of a merge, retired when that one has an approved voice already', async () => {
    const binding = { universeId: 'universe-kept', characterId: 'character-kept' };
    const move = async (taken) => {
      queryMock.mockReset()
        .mockResolvedValueOnce({ rows: [{ data: PROFILE }] })
        .mockResolvedValueOnce({ rows: taken ? [{ '?column?': 1 }] : [] })
        .mockResolvedValueOnce({ rows: [] });
      await moveVoiceProfile(PROFILE.id, binding);
      const [, [id, universeId, characterId, status, data]] = queryMock.mock.calls[2];
      expect([id, universeId, characterId]).toEqual([PROFILE.id, binding.universeId, binding.characterId]);
      expect(JSON.parse(data)).toMatchObject({ binding, voiceId: PROFILE.voiceId, approval: { status } });
      return status;
    };
    expect(await move(false)).toBe('approved');
    expect(await move(true)).toBe('retired');
  });

  describe('withdrawal during promotion', () => {
    const jobId = '11111111-2222-4333-8444-555555555555';
    const checkpointId = 'checkpoint-20';
    const draft = { ...PROFILE, approval: { status: 'draft' } };

    async function startRace({ withdrawSibling = false, checkpoint = false } = {}) {
      const sibling = { ...PROFILE, id: 'example-sibling' };
      const records = new Map([draft, sibling].map(item => [item.id, item]));
      const directory = profileArtifactDirectory(withdrawSibling ? sibling.id : draft.id);
      const runDir = join(directory, 'fine-tune', jobId);
      await mkdir(runDir, { recursive: true });
      await writeFile(join(runDir, 'job.json'), JSON.stringify({
        id: jobId, profileId: draft.id, ...draft.binding, status: 'completed', trainingAdapter: 'qwen-tts-sft-12hz',
        checkpoints: [{ id: checkpointId, step: 20, checkpointPath: join(runDir, checkpointId), modelRevision: 'example-revision' }],
      }));
      const entered = Promise.withResolvers();
      const resume = Promise.withResolvers();
      queryMock.mockImplementation(async (sql, args) => {
        if (sql.startsWith('SELECT data FROM voice_profiles WHERE id')) {
          return { rows: records.has(args[0]) ? [{ data: records.get(args[0]) }] : [] };
        }
        if (sql.includes("approval_status = 'approved' AND id !=")) {
          // Pause after the target read, before retiring any current siblings.
          const previouslyApproved = [{ data: sibling }];
          entered.resolve();
          await resume.promise;
          if (sql.startsWith('SELECT')) return { rows: previouslyApproved };
          if (records.has(sibling.id)) records.set(sibling.id, { ...sibling, approval: { status: 'retired' } });
          return { rows: [] };
        }
        if (sql.startsWith('SELECT id FROM voice_profiles')) {
          return { rows: records.has(args[0]) ? [{ id: args[0] }] : [] };
        }
        if (sql.startsWith('DELETE FROM voice_profiles')) args[0].forEach(id => records.delete(id));
        if (sql.startsWith('INSERT') || (sql.startsWith('UPDATE') && records.has(args[0]))) {
          records.set(args[0], JSON.parse(args[4]));
          return { rows: [{ id: args[0] }] };
        }
        return { rows: [] };
      });
      const { promoteCheckpoint } = await import('./fineTuning.js');
      const promotion = checkpoint
        ? promoteCheckpoint({ profileId: draft.id, jobId, checkpointId })
        : promoteVoiceProfile(draft.id);
      await entered.promise;
      const withdrawn = withdrawSibling ? sibling.id : draft.id;
      const deletion = deleteVoiceProfile(withdrawn);
      try {
        if (withdrawSibling) await deletion;
        else {
          await new Promise(resolve => setImmediate(resolve));
          expect(records.has(withdrawn)).toBe(true);
        }
      } finally {
        resume.resolve();
        await Promise.all([promotion, deletion]);
      }
      expect(records.has(withdrawn)).toBe(false);
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
      return records;
    }

    it.each([['draft', false], ['checkpoint', true]])('withdraws the target after an in-flight %s promotion', async (_kind, checkpoint) => {
      await startRace({ checkpoint });
    });

    it('refuses an explicit checkpoint target that has already been withdrawn', async () => {
      queryMock.mockResolvedValue({ rows: [] });
      await expect(promoteFineTunedProfile({ profileId: draft.id, ...draft.binding }))
        .rejects.toMatchObject({ code: 'VOICE_PROFILE_NOT_FOUND' });
      expect(runTransaction).not.toHaveBeenCalled();
      await expect(access(profileArtifactDirectory(draft.id))).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('finishes promotion when an approved sibling is withdrawn before retirement', async () => {
      const rows = await startRace({ withdrawSibling: true });
      expect(rows.get(draft.id).approval.status).toBe('approved');
    });
  });

  it('prefers an approved local profile and visibly degrades to a character preset or project default', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ data: PROFILE }] });
    await expect(resolveCharacterVoice({
      universeId: 'universe-1', characterId: 'character-1', characterVoiceId: 'piper:en_GB-jenny_dioco-medium',
    })).resolves.toMatchObject({ source: 'profile', profileId: PROFILE.id, degraded: false });

    queryMock.mockResolvedValueOnce({ rows: [] });
    await expect(resolveCharacterVoice({
      universeId: 'universe-1', characterId: 'character-1', characterVoiceId: 'piper:en_GB-jenny_dioco-medium',
    })).resolves.toMatchObject({ source: 'character-preset', degraded: false });

    queryMock.mockResolvedValueOnce({ rows: [] });
    await expect(resolveCharacterVoice({ universeId: 'universe-1', characterId: 'character-1' }))
      .resolves.toMatchObject({ source: 'project-default', degraded: true });
  });

  it('reports a route-disabled approved profile as unavailable before using the portable fallback', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ data: PROFILE }] });
    await expect(resolveCharacterVoice({
      universeId: 'universe-1', characterId: 'character-1',
      characterVoiceId: 'piper:en_GB-jenny_dioco-medium', route: 'interactive',
    })).resolves.toMatchObject({
      source: 'character-preset', degraded: true, warning: expect.stringMatching(/unavailable for interactive/i),
    });
  });

  it('records dialogue lineage locally with the effective controls and timing', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] });
    await recordVoiceProfileRender({
      issueId: 'iss-1', lineId: 'line-001', audioFilename: 'vo-local-profile.wav', latencyMs: 24, durationMs: 850,
      provenance: {
        profileId: PROFILE.id, profileRevision: 2, engine: 'kokoro', modelRevision: 'kokoro-test:q8',
        effectiveControls: { rate: 0.9 }, mastering: PROFILE.mastering,
      },
    });
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO voice_profile_renders'), expect.arrayContaining([
      'iss-1', 'line-001', PROFILE.id, 2,
    ]));
    const saved = JSON.parse(queryMock.mock.calls[0][1][4]);
    expect(saved).toMatchObject({
      profileId: PROFILE.id,
      profileRevision: 2,
      audioFilename: 'vo-local-profile.wav',
      effectiveControls: { rate: 0.9 },
      timing: { latencyMs: 24, durationMs: 850 },
      mastering: PROFILE.mastering,
    });
  });

  it('saves playback evidence and route atomically for the rendered revision and rejects stale revisions', async () => {
    const benchmark = {
      renderedAt: '2026-09-01T00:00:00.000Z', profileRevision: PROFILE.version,
      interactiveLatencyMs: 120, similarityScore: null,
      interactiveMeasurement: { boundary: 'browser-playing-segmented', synthesisLatencyMs: 90, renderRequestLatencyMs: 100, playbackStartupMs: 20, modelRevision: PROFILE.modelRevision },
    };
    const interactive = { enabled: true, maxFirstAudioMs: 900 };
    queryMock.mockResolvedValueOnce({ rows: [{ data: { ...PROFILE, benchmark, routes: { ...PROFILE.routes, interactive } } }] });
    const saved = await saveProfileBenchmark(PROFILE, benchmark, { interactive });
    expect(saved.benchmark.interactiveMeasurement).toEqual(benchmark.interactiveMeasurement);
    expect(saved.routes.interactive).toEqual(interactive);
    const [sql, args] = queryMock.mock.calls[0];
    expect(sql).toContain("(data->>'version')::int = $3");
    expect(sql).toContain("COALESCE(NULLIF(data->'benchmark', 'null'::jsonb), '{}'::jsonb) || ($2::jsonb->'benchmark')");
    expect(JSON.parse(args[1]).benchmark).not.toHaveProperty('lines');
    expect(JSON.parse(args[1]).benchmark.interactiveMeasurement).toEqual(benchmark.interactiveMeasurement);
    expect(args[2]).toBe(PROFILE.version);
    expect(JSON.parse(args[3])).toEqual(interactive);
    queryMock.mockResolvedValueOnce({ rows: [] });
    await expect(saveProfileBenchmark(PROFILE, benchmark, { interactive })).rejects.toMatchObject({ code: 'VOICE_PROFILE_BENCHMARK_STALE' });
  });

  it('rejects a profile on a disabled route instead of silently synthesizing it', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ data: PROFILE }] });
    await expect(getProfileForSynthesis(PROFILE.id, 'interactive'))
      .rejects.toMatchObject({ code: 'VOICE_PROFILE_ROUTE_DISABLED' });
  });

  it('hydrates legacy 11-key sample profiles with neutral modulation defaults and renames profiles atomically', async () => {
    const legacySample = sanitizeVoiceProfile({
      id: 'a31248db-812e-4b5d-b205-ef819592a200',
      library: true,
      label: 'Microphone take',
      kind: 'sample',
      engine: 'sample',
      sample: {
        frames: 48000,
        outputs: [{
          id: '225e25b6-7033-43ad-8d3d-157bb14db676',
          label: 'Adam',
          start: 0,
          end: 48000,
          frames: 48000,
          sha256: 'a'.repeat(64),
          createdAt: '2026-12-25T00:00:00.000Z',
          settings: {
            pitch: 0, formant: 0, pace: 1, warmth: 0, presence: 0, air: 0,
            lowCut: 0, deEss: 0, drive: 0, compression: 0, gain: 0,
          },
        }],
      },
    });
    expect(legacySample).not.toBeNull();
    expect(legacySample.sample.outputs[0].settings).toMatchObject({
      subOctave: 0, vibrato: 0, vibratoRate: 5.5, tremolo: 0, chorus: 0,
      ringMod: 0, ringHz: 110, bitcrush: 0, bandLimit: 0, ambience: 0,
    });

    queryMock
      .mockResolvedValueOnce({ rows: [{ data: legacySample }] })
      .mockResolvedValueOnce({ rows: [] });
    const renamed = await renameVoiceProfile(legacySample.id, { label: '  Adam  ' });
    expect(renamed).toMatchObject({ id: legacySample.id, label: 'Adam', version: legacySample.version + 1 });
    expect(queryMock.mock.calls[1][0]).toContain('UPDATE voice_profiles SET data = $2::jsonb');
  });
});

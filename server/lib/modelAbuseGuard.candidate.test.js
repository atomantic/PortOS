import { describe, expect, it } from 'vitest';
import {
  MODEL_ABUSE_GUARD,
  MODEL_ABUSE_GUARD_CANDIDATE,
  MODEL_ABUSE_GUARD_CANDIDATE_BLOCK_SCORE,
  MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP,
  MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS,
  MODEL_ABUSE_GUARD_CANDIDATE_FILES,
  MODEL_ABUSE_GUARD_CANDIDATE_STAGES,
  MODEL_ABUSE_GUARD_CANDIDATE_TIMEOUT_CODE,
  MODEL_ABUSE_GUARD_SHADOW_CELLS,
  modelAbuseGuardCandidateStageReadiness,
  modelAbuseGuardShadowCell,
  normalizeModelAbuseGuardCandidateResult,
} from './modelAbuseGuard.js';

describe('shadow guard candidate contract (#21704)', () => {
  it('pins one revision and an exact file list whose only weights are safetensors', () => {
    expect(MODEL_ABUSE_GUARD_CANDIDATE).toMatchObject({
      repository: 'Horizon-Labs/prompt-injection-guard-base', gated: false, license: 'Apache-2.0', contextTokens: 8192,
    });
    expect(MODEL_ABUSE_GUARD_CANDIDATE.revision).toMatch(/^[a-f0-9]{40}$/);
    expect(MODEL_ABUSE_GUARD_CANDIDATE.id).not.toBe(MODEL_ABUSE_GUARD.id);
    expect(MODEL_ABUSE_GUARD_CANDIDATE_FILES.map((file) => file.name)).toEqual([
      'config.json', 'model.safetensors', 'special_tokens_map.json', 'tokenizer.json', 'tokenizer_config.json',
    ]);
    // No pickle, no repository code, no second weight format: a name is a bare safetensors or JSON file.
    for (const file of MODEL_ABUSE_GUARD_CANDIDATE_FILES) {
      expect(file.name).toMatch(/^[a-z_]+\.(?:json|safetensors)$/);
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(Number.isInteger(file.bytes) && file.bytes > 0).toBe(true);
    }
    expect(MODEL_ABUSE_GUARD_CANDIDATE_FILES.reduce((total, file) => total + file.bytes, 0)).toBe(MODEL_ABUSE_GUARD_CANDIDATE.downloadBytes);
  });

  it('lists the install stages in installer order, with no access-token stage for an ungated model', () => {
    expect(MODEL_ABUSE_GUARD_CANDIDATE_STAGES.map((stage) => stage.id)).toEqual(['python', 'venv', 'packages', 'model']);
    expect(modelAbuseGuardCandidateStageReadiness({ pythonAvailable: true, venvReady: true }).map((stage) => stage.ready))
      .toEqual([true, true, false, false]);
    expect(modelAbuseGuardCandidateStageReadiness().every((stage) => stage.ready === false)).toBe(true);
  });

  const reply = (overrides = {}) => ({ schemaVersion: 1, complete: true, tokenCount: 900, windowCount: 1, maxInjectionScore: 0.02, ...overrides });

  it('reduces a complete reply to whether the candidate would block, at the model card threshold', () => {
    expect(normalizeModelAbuseGuardCandidateResult(reply())).toEqual({ ok: true, blocked: false, tokenCount: 900, windowCount: 1 });
    expect(normalizeModelAbuseGuardCandidateResult(reply({ maxInjectionScore: MODEL_ABUSE_GUARD_CANDIDATE_BLOCK_SCORE }))).toMatchObject({ ok: true, blocked: true });
    expect(normalizeModelAbuseGuardCandidateResult(reply({ maxInjectionScore: MODEL_ABUSE_GUARD_CANDIDATE_BLOCK_SCORE - 0.001 }))).toMatchObject({ ok: true, blocked: false });
    expect(normalizeModelAbuseGuardCandidateResult(reply({ maxInjectionScore: 1 }))).toMatchObject({ blocked: true });
  });

  it('requires the reply to account for every window of the complete token stream', () => {
    const step = MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS - MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP;
    const full = MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS;
    for (const [tokenCount, windowCount] of [[1, 1], [full, 1], [full + 1, 2], [full + step, 2], [full + step + 1, 3], [5001, 3]]) {
      expect(normalizeModelAbuseGuardCandidateResult(reply({ tokenCount, windowCount }))).toMatchObject({ ok: true, windowCount });
      for (const wrong of [windowCount - 1, windowCount + 1]) {
        expect(normalizeModelAbuseGuardCandidateResult(reply({ tokenCount, windowCount: wrong })))
          .toEqual({ ok: false, code: 'guard-candidate-response-invalid' });
      }
    }
  });

  it('refuses a reply that is partial, malformed or out of range', () => {
    for (const invalid of [
      null, undefined, 'SAFE', [], {},
      reply({ schemaVersion: 2 }), reply({ complete: false }), reply({ tokenCount: 0 }), reply({ tokenCount: 1.5 }),
      reply({ maxInjectionScore: -0.1 }), reply({ maxInjectionScore: 1.1 }), reply({ maxInjectionScore: Number.NaN }),
      reply({ maxInjectionScore: '0.9' }), reply({ maxInjectionScore: undefined }),
    ]) {
      expect(normalizeModelAbuseGuardCandidateResult(invalid)).toEqual({ ok: false, code: 'guard-candidate-response-invalid' });
    }
  });

  it('puts every screen in exactly one agreement cell', () => {
    const pass = { ok: true, blocked: false };
    const block = { ok: true, blocked: true };
    expect(modelAbuseGuardShadowCell(false, pass)).toBe('bothPass');
    expect(modelAbuseGuardShadowCell(true, block)).toBe('bothBlock');
    expect(modelAbuseGuardShadowCell(true, pass)).toBe('onlyCurrentBlocks');
    expect(modelAbuseGuardShadowCell(false, block)).toBe('onlyCandidateBlocks');
    expect(modelAbuseGuardShadowCell(false, { ok: false, code: MODEL_ABUSE_GUARD_CANDIDATE_TIMEOUT_CODE })).toBe('candidateTimeout');
    for (const failed of [{ ok: false, code: 'guard-candidate-not-ready' }, { ok: false }, null, undefined, { blocked: true }]) {
      expect(modelAbuseGuardShadowCell(true, failed)).toBe('candidateUnavailable');
    }
    expect(MODEL_ABUSE_GUARD_SHADOW_CELLS).toEqual([
      'bothPass', 'bothBlock', 'onlyCurrentBlocks', 'onlyCandidateBlocks', 'candidateUnavailable', 'candidateTimeout',
    ]);
  });
});

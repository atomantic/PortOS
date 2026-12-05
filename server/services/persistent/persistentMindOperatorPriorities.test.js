import { describe, expect, it, vi } from 'vitest';
import { deriveOperatorPriorities, formatOperatorPriorities, shadowOperatorPriorities } from './persistentMindOperatorPriorities.js';

const maintenance = { granted: true, sources: {
  automations: { failedLatest: 2, details: 'private issue ID' },
  health: { blockedTasks: 1 },
  actions: { sources: { updates: { total: null, lowerBound: 3 } } },
} };
const world = { canRead: true, status: 'available', connected: true, liveChat: 'untrusted world content' };

describe('observed operating priorities', () => {
  it('orders supported signals and includes reachable Eidoverse as valid work without copying prose', () => {
    const hints = deriveOperatorPriorities(maintenance, world);
    expect(hints.map(({ id }) => id)).toEqual(['automations', 'agents', 'software', 'eidoverse']);
    expect(formatOperatorPriorities(hints)).toContain('It is fine to choose justified work outside the shortlist or to wait.');
    expect(JSON.stringify(hints)).not.toMatch(/private issue ID|untrusted world content/);
    expect(deriveOperatorPriorities({ ...maintenance, granted: false }, { ...world, connected: false })).toEqual([]);
  });

  it('does not invoke Jev by default or for a single candidate', async () => {
    const score = vi.fn();
    const hints = deriveOperatorPriorities(maintenance, world);
    await expect(shadowOperatorPriorities(hints, 'none', { score })).resolves.toBeNull();
    await expect(shadowOperatorPriorities(hints.slice(0, 1), 'jev-shadow', { score })).resolves.toMatch(/skipped/);
    expect(score).not.toHaveBeenCalled();
  });

  it('compares a bounded local shortlist without changing it; can abstain', async () => {
    const hints = deriveOperatorPriorities(maintenance, world);
    const before = JSON.stringify(hints);
    const score = vi.fn(async ({ hypotheses }) => ({ ok: true, scores: hypotheses.map((hypothesis, i) => ({ hypothesis, entailment: i === 3 ? 0.95 : 0.1 })) }));
    await expect(shadowOperatorPriorities(hints, 'jev-shadow', { score })).resolves.toMatch(/Eidoverse stewardship; priority hints unchanged/);
    expect(score).toHaveBeenCalledWith(expect.objectContaining({ warmOnly: true, timeoutMs: 2500 }));
    expect(JSON.stringify(score.mock.calls)).not.toMatch(/private issue ID|untrusted world content/);
    expect(JSON.stringify(hints)).toBe(before);
    score.mockImplementationOnce(async ({ hypotheses }) => ({ ok: true, scores: hypotheses.map(hypothesis => ({ hypothesis, entailment: 0.5 })) }));
    await expect(shadowOperatorPriorities(hints, 'jev-shadow', { score })).resolves.toMatch(/abstained/);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

// In-memory file adapter with a controllable write barrier.
const fs = vi.hoisted(() => ({ content: null, gate: null, failNextWrite: false }));

vi.mock('../lib/fileUtils.js', () => ({
  PATHS: { messages: '/virtual/messages' },
  ensureDir: async () => {},
  readJSONFileStrict: async () => ({ ok: true, value: JSON.parse(fs.content) }),
  atomicWrite: async (_path, data) => {
    if (fs.gate) await fs.gate;
    if (fs.failNextWrite) { fs.failNextWrite = false; throw new Error('disk full'); }
    fs.content = JSON.stringify(data);
  }
}));

const { recordCorrection, getTriageRules: listRules, purgeTriageRules } = await import('./messageTriageRules.js');

const corr = (from, extra = {}) => ({ from, subject: 's', triaged: 'archive', corrected: 'delete', ...extra });

beforeEach(() => {
  fs.content = JSON.stringify({ rules: [] });
  fs.gate = null;
  fs.failNextWrite = false;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('messageTriageRules write serialization', () => {
  it('does not include the sender address in correction logs', async () => {
    const log = vi.spyOn(console, 'log');
    await recordCorrection(corr('alice@example.com'));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('archive -> delete'));
    expect(log.mock.calls.flat().join(' ')).not.toContain('alice@example.com');
  });

  it('persists both rules for overlapping corrections from different senders', async () => {
    let release;
    fs.gate = new Promise(r => { release = r; });
    const a = recordCorrection(corr('a@example.com'));
    const b = recordCorrection(corr('b@example.com'));
    release();
    await Promise.all([a, b]);
    expect((await listRules()).map(r => r.senderPattern).sort()).toEqual(['a@example.com', 'b@example.com']);
  });

  it('persists both increments for overlapping corrections of one existing pattern', async () => {
    await recordCorrection(corr('a@example.com'));
    let release;
    fs.gate = new Promise(r => { release = r; });
    const p = [recordCorrection(corr('a@example.com')), recordCorrection(corr('a@example.com'))];
    release();
    await Promise.all(p);
    const rules = await listRules();
    expect(rules).toHaveLength(1);
    expect(rules[0].count).toBe(3);
  });


  it('a rejected mutation does not poison later queued operations', async () => {
    fs.failNextWrite = true;
    const failed = recordCorrection(corr('a@example.com'));
    const ok = recordCorrection(corr('b@example.com'));
    await expect(failed).rejects.toThrow('disk full');
    await ok;
    expect((await listRules()).map(r => r.senderPattern)).toEqual(['b@example.com']);
  });
});

describe('messageTriageRules account scope and erasure', () => {
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';
  const fix = (from, accountId, extra = {}) => ({ from, triaged: 'archive', corrected: 'delete', source: 'outlook', accountId, ...extra });

  it('stores the account and never the message subject', async () => {
    await recordCorrection({ ...fix('a@example.com', A), subject: 'Example private subject' });
    const [rule] = await listRules();
    expect(rule).toMatchObject({ senderPattern: 'a@example.com', accountId: A, source: 'outlook' });
    expect(rule).not.toHaveProperty('exampleSubject');
    expect(JSON.stringify(fs.content)).not.toContain('Example private subject');
  });

  it('keeps separate rules for the same sender on two accounts', async () => {
    await recordCorrection(fix('a@example.com', A));
    await recordCorrection(fix('a@example.com', B));
    expect((await listRules()).map(r => r.accountId).sort()).toEqual([A, B].sort());
  });

  it('purges only the deleted account rules while another account of the same source remains', async () => {
    await recordCorrection(fix('a@example.com', A));
    await recordCorrection(fix('b@example.com', B));
    await recordCorrection({ from: 'legacy@example.com', triaged: 'archive', corrected: 'delete', source: 'outlook' });

    expect(await purgeTriageRules(A, { remainingTypes: ['outlook'] })).toEqual({ deleted: 1 });
    expect((await listRules()).map(r => r.senderPattern).sort()).toEqual(['b@example.com', 'legacy@example.com']);
  });

  it('also purges rules with no accountId once no account of their source remains', async () => {
    await recordCorrection(fix('a@example.com', A));
    await recordCorrection({ from: 'legacy@example.com', triaged: 'archive', corrected: 'delete', source: 'teams' });

    expect(await purgeTriageRules(A, { remainingTypes: ['outlook', 'gmail'] })).toEqual({ deleted: 2 });
    expect(await listRules()).toEqual([]);
  });

  it('does not write when nothing matches', async () => {
    await recordCorrection(fix('b@example.com', B));
    const before = fs.content;
    expect(await purgeTriageRules(A, { remainingTypes: ['outlook'] })).toEqual({ deleted: 0 });
    expect(fs.content).toBe(before);
  });

  it('ignores a missing account id', async () => {
    await recordCorrection(fix('b@example.com', B));
    expect(await purgeTriageRules('', { remainingTypes: [] })).toEqual({ deleted: 0 });
    expect(await listRules()).toHaveLength(1);
  });
});

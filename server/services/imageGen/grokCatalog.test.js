import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';

const bufferedSpawn = vi.hoisted(() => vi.fn());
vi.mock('../../lib/bufferedSpawn.js', async (importOriginal) => ({ ...await importOriginal(), bufferedSpawn }));

const { detectGrokCatalog, grokCatalogFromVersionOutput, GROK_CATALOGS, _resetGrokCatalogCacheForTests } = await import('./grokCatalog.js');

afterEach(() => vi.unstubAllEnvs());

const version = (stdout, extra = {}) => ({ code: 0, stdout, stderr: '', ...extra });

beforeEach(() => {
  bufferedSpawn.mockReset();
  _resetGrokCatalogCacheForTests();
});

describe('grokCatalogFromVersionOutput', () => {
  it('identifies the unified CLI by its tag or a 2.x version', () => {
    expect(grokCatalogFromVersionOutput('grok 2.0.9 (abc123) [unified]\n')).toBe(GROK_CATALOGS.unified);
    expect(grokCatalogFromVersionOutput('grok 2.1.0\n')).toBe(GROK_CATALOGS.unified);
  });

  it('identifies a 1.x CLI as the legacy catalog', () => {
    expect(grokCatalogFromVersionOutput('grok 1.0.70\n')).toBe(GROK_CATALOGS.legacy);
  });

  it('returns null when nothing identifies the generation', () => {
    expect(grokCatalogFromVersionOutput('grok dev build')).toBeNull();
    expect(grokCatalogFromVersionOutput('')).toBeNull();
  });

  it('never offers 3:2 or 2:3 on the unified catalog', () => {
    expect(GROK_CATALOGS.unified.aspectRatios).not.toContain('3:2');
    expect(GROK_CATALOGS.unified.aspectRatios).not.toContain('2:3');
    expect(GROK_CATALOGS.legacy.aspectRatios).toContain('3:2');
  });
});

describe('detectGrokCatalog', () => {
  it('probes --version once per process and reuses the answer', async () => {
    vi.stubEnv('XAI_API_KEY', 'example-grok-key');
    vi.stubEnv('PGPASSWORD', 'example-db-password');
    bufferedSpawn.mockResolvedValue(version('grok 2.0.9 [unified]\n'));
    const first = await detectGrokCatalog({});
    const second = await detectGrokCatalog({});
    expect(first).toBe(GROK_CATALOGS.unified);
    expect(second).toBe(first);
    expect(bufferedSpawn).toHaveBeenCalledTimes(1);
    expect(bufferedSpawn.mock.calls[0][1]).toEqual(['--version']);
    expect(bufferedSpawn.mock.calls[0][2].env.XAI_API_KEY).toBe('example-grok-key');
    expect(bufferedSpawn.mock.calls[0][2].env.PGPASSWORD).toBeUndefined();
  });

  it('probes each configured binary separately', async () => {
    bufferedSpawn.mockResolvedValueOnce(version('grok 2.0.9 [unified]')).mockResolvedValueOnce(version('grok 1.0.70'));
    expect(await detectGrokCatalog({ bin: '/opt/new/grok' })).toBe(GROK_CATALOGS.unified);
    expect(await detectGrokCatalog({ bin: '/opt/old/grok' })).toBe(GROK_CATALOGS.legacy);
  });

  it.each([
    ['unparseable output', version('hello')],
    ['a spawn error', { error: new Error('ENOENT'), stdout: '', stderr: '' }],
    ['a timeout', { timedOut: true, stdout: '', stderr: '' }],
    ['a non-zero exit', { code: 3, stdout: '', stderr: '' }],
  ])('fails fast naming the tools and Codex on %s, without caching the failure', async (_label, result) => {
    bufferedSpawn.mockResolvedValueOnce(result);
    await expect(detectGrokCatalog({})).rejects.toMatchObject({
      code: 'GROK_CLI_UNIDENTIFIED', message: expect.stringMatching(/GenerateImage.*image_edit.*Codex/s),
    });
    bufferedSpawn.mockResolvedValueOnce(version('grok 2.0.9 [unified]'));
    expect(await detectGrokCatalog({})).toBe(GROK_CATALOGS.unified);
  });
});

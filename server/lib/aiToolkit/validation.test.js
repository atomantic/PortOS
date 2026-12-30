import { describe, it, expect } from 'vitest';
import { sanitizeScreenshotRefs, providerCreateSchema, providerSchema, providerActiveSchema, PROVIDER_MODE_OVERRIDE_KEYS, validate } from './validation.js';
import { CLI_ONLY_KEYS, MODE_GROUPED_KEYS } from './internal/providerModes.js';

describe('sanitizeScreenshotRefs — POST /api/runs screenshot hardening (#1870)', () => {
  it('keeps an in-dir image basename unchanged', () => {
    expect(sanitizeScreenshotRefs(['shot.png'])).toEqual({ safe: ['shot.png'], rejected: [] });
  });

  it('neutralizes the legit absolute path the RunnerPage uploads under data/screenshots to its basename', () => {
    // /api/screenshots returns an absolute `path`; the RunnerPage forwards it
    // verbatim — basename rebases it to a screenshots-dir-relative ref.
    expect(sanitizeScreenshotRefs(['/home/user/portos/data/screenshots/grab.png']))
      .toEqual({ safe: ['grab.png'], rejected: [] });
  });

  it('rejects `../` traversal that escapes to a non-image file', () => {
    const { safe, rejected } = sanitizeScreenshotRefs(['../../../../etc/passwd']);
    expect(safe).toEqual([]);
    expect(rejected).toEqual(['../../../../etc/passwd']);
  });

  it('rejects an absolute path to a non-image file outside the screenshots dir', () => {
    const { safe, rejected } = sanitizeScreenshotRefs(['/etc/passwd']);
    expect(safe).toEqual([]);
    expect(rejected).toEqual(['/etc/passwd']);
  });

  it('collapses a traversal path that happens to end in an image extension to a harmless in-dir basename', () => {
    // basename neutralizes the escape; the result is a screenshots-dir ref that
    // simply won't exist (the loader then skips it) — never an arbitrary read.
    expect(sanitizeScreenshotRefs(['../../secret/evil.png'])).toEqual({ safe: ['evil.png'], rejected: [] });
  });

  it('rejects disallowed extensions and dotfiles with no extension', () => {
    expect(sanitizeScreenshotRefs(['notes.txt', '.env']))
      .toEqual({ safe: [], rejected: ['notes.txt', '.env'] });
  });

  it('is case-insensitive on the extension allow-list', () => {
    expect(sanitizeScreenshotRefs(['Shot.PNG', 'pic.JPEG']))
      .toEqual({ safe: ['Shot.PNG', 'pic.JPEG'], rejected: [] });
  });

  it('partitions a mixed list into safe + rejected', () => {
    const { safe, rejected } = sanitizeScreenshotRefs([
      'a.png',
      '../../../../etc/passwd',
      'b.webp',
      'readme.md',
    ]);
    expect(safe).toEqual(['a.png', 'b.webp']);
    expect(rejected).toEqual(['../../../../etc/passwd', 'readme.md']);
  });

  it('treats non-string and empty entries as rejected', () => {
    const { safe, rejected } = sanitizeScreenshotRefs(['ok.png', '', 42, null]);
    expect(safe).toEqual(['ok.png']);
    expect(rejected).toEqual(['', '42', 'null']);
  });

  it('returns empty partitions for a non-array input', () => {
    expect(sanitizeScreenshotRefs(undefined)).toEqual({ safe: [], rejected: [] });
    expect(sanitizeScreenshotRefs('x.png')).toEqual({ safe: [], rejected: [] });
  });
});

const minimalProvider = { name: 'Codex CLI', type: 'cli' };

describe('providerSchema', () => {
  it('accepts a minimal cli provider (name + type only)', () => {
    expect(providerSchema.safeParse(minimalProvider).success).toBe(true);
  });

  it('rejects a whitespace-only name and trims the rest', () => {
    expect(providerSchema.safeParse({ ...minimalProvider, name: '   ' }).success).toBe(false);
    expect(providerSchema.safeParse({ ...minimalProvider, name: '  Codex  ' }).data.name).toBe('Codex');
  });

  it('normalizes surrounding command whitespace before persistence', () => {
    const result = providerSchema.safeParse({ ...minimalProvider, command: '  codex  ' });
    expect(result.success).toBe(true);
    expect(result.data.command).toBe('codex');
  });

  it('accepts the explicit MTPLX marker and rejects a non-boolean value', () => {
    expect(providerSchema.safeParse({ ...minimalProvider, mtplxBacked: true }).success).toBe(true);
    expect(providerSchema.safeParse({ ...minimalProvider, mtplxBacked: 'true' }).success).toBe(false);
    expect(providerSchema.safeParse({ ...minimalProvider, vllmBacked: true }).success).toBe(true);
    expect(providerSchema.safeParse({ ...minimalProvider, vllmBacked: 'true' }).success).toBe(false);
  });

  it('accepts the explicit OrcaRouter marker and rejects a non-boolean value', () => {
    expect(providerSchema.safeParse({ ...minimalProvider, orcarouterBacked: true }).success).toBe(true);
    expect(providerSchema.safeParse({ ...minimalProvider, orcarouterBacked: 'true' }).success).toBe(false);
  });

  it('validates the Codex text-transport read-risk acknowledgement', () => {
    expect(providerSchema.safeParse({
      ...minimalProvider,
      textTransportReadRiskAcknowledged: true,
    }).success).toBe(true);
    expect(providerSchema.safeParse({
      ...minimalProvider,
      textTransportReadRiskAcknowledged: 'yes',
    }).success).toBe(false);
  });

  it('accepts only a boolean for Claude TUI low-priority continuation', () => {
    expect(providerSchema.safeParse({
      ...minimalProvider,
      type: 'tui',
      command: 'claude',
      lowPriorityOnUsageLimit: true,
    }).success).toBe(true);
    expect(providerSchema.safeParse({
      ...minimalProvider,
      lowPriorityOnUsageLimit: 'true',
    }).success).toBe(false);
  });

  describe('endpoint empty-string/null → undefined coercion', () => {
    it('coerces endpoint: "" to undefined so the URL check is skipped for CLI providers', () => {
      const r = providerSchema.safeParse({ ...minimalProvider, endpoint: '' });
      expect(r.success).toBe(true);
      expect(r.data.endpoint).toBeUndefined();
    });

    it('coerces endpoint: null to undefined', () => {
      const r = providerSchema.safeParse({ ...minimalProvider, endpoint: null });
      expect(r.success).toBe(true);
      expect(r.data.endpoint).toBeUndefined();
    });

    it('keeps a valid URL endpoint', () => {
      const r = providerSchema.safeParse({ ...minimalProvider, type: 'api', endpoint: 'https://api.example.com' });
      expect(r.success).toBe(true);
      expect(r.data.endpoint).toBe('https://api.example.com');
    });

    it('rejects a non-empty, non-URL endpoint', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, endpoint: 'not-a-url' }).success).toBe(false);
    });

    it.each([
      'http://169.254.169.254/latest/meta-data',
      'http://100.100.100.200/latest/meta-data',
      'http://[fd00:ec2::254]/latest/meta-data',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://[::ffff:0:169.254.169.254]/v1',
      'http://[::ffff:0:100.100.100.200]/v1',
      'http://[64:ff9b::169.254.169.254]/v1',
      'http://[64:ff9b:1::169.254.169.254]/v1',
      'http://[64:ff9b:1:1234:5678:9abc:169.254.169.254]/v1',
      'http://[64:ff9b:1:a9fe:a9:fe00::]/v1',
      'http://[64:ff9b:1:12a9:fe:a9fe::]/v1',
      'http://[64:ff9b:1:1234:a9:fea9:fe00::]/v1',
      'http://[2002:a9fe:a9fe::]/v1',
      'file:///etc/passwd',
      'ftp://localhost:11434/v1',
    ])('rejects blocked metadata or non-HTTP(S) endpoint %s on create and partial update', (endpoint) => {
      expect(providerSchema.safeParse({ ...minimalProvider, type: 'api', endpoint }).success).toBe(false);
      expect(providerSchema.partial().safeParse({ endpoint }).success).toBe(false);
    });

    it.each([
      'http://127.0.0.1:11434/v1',
      'http://localhost:11434/v1',
      'https://custom-llm.example.com/v1',
    ])('accepts valid non-metadata HTTP(S) endpoint %s', (endpoint) => {
      expect(providerSchema.safeParse({ ...minimalProvider, type: 'api', endpoint }).success).toBe(true);
    });
  });

  describe('id slug regex', () => {
    it('accepts a lowercase-alphanumeric-with-hyphens id', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'codex' }).success).toBe(true);
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'claude-ollama-1' }).success).toBe(true);
    });

    it('rejects uppercase, leading hyphen, and disallowed characters', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'Codex' }).success).toBe(false);
      expect(providerSchema.safeParse({ ...minimalProvider, id: '-codex' }).success).toBe(false);
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'codex_cli' }).success).toBe(false);
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'codex cli' }).success).toBe(false);
    });

    it('rejects an id over the 80-char max', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'a'.repeat(81) }).success).toBe(false);
      expect(providerSchema.safeParse({ ...minimalProvider, id: 'a'.repeat(80) }).success).toBe(true);
    });
  });

  describe('numCtx 512–1048576 bounds', () => {
    it('accepts values at the inclusive bounds', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: 512 }).success).toBe(true);
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: 1048576 }).success).toBe(true);
    });

    it('rejects values below 512 and above 1048576', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: 511 }).success).toBe(false);
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: 1048577 }).success).toBe(false);
    });

    it('rejects a non-integer numCtx', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: 1024.5 }).success).toBe(false);
    });

    it('accepts null (unset)', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, numCtx: null }).success).toBe(true);
    });
  });

  describe('Ollama generation controls', () => {
    it('accepts temperature and thinking mode within their safe bounds', () => {
      const result = providerSchema.safeParse({ ...minimalProvider, temperature: 0.6, thinking: false });
      expect(result.success).toBe(true);
      expect(result.data).toMatchObject({ temperature: 0.6, thinking: false });
    });

    it('rejects an out-of-range Ollama temperature', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, temperature: 2.1 }).success).toBe(false);
    });
  });

  describe('default reasoning effort', () => {
    it('accepts known effort levels and treats an empty UI value as unset', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, effort: 'xhigh' }).success).toBe(true);
      const empty = providerSchema.safeParse({ ...minimalProvider, effort: '' });
      expect(empty.success).toBe(true);
      expect(empty.data.effort).toBeNull();
    });

    it('rejects an unknown effort level', () => {
      expect(providerSchema.safeParse({ ...minimalProvider, effort: 'turbo' }).success).toBe(false);
    });
  });

  describe('type enum + required name', () => {
    it('rejects an unknown type and a missing/empty name', () => {
      expect(providerSchema.safeParse({ name: 'X', type: 'magic' }).success).toBe(false);
      expect(providerSchema.safeParse({ type: 'cli' }).success).toBe(false);
      expect(providerSchema.safeParse({ name: '', type: 'cli' }).success).toBe(false);
    });

    it('accepts each valid type', () => {
      for (const type of ['cli', 'api', 'tui']) {
        expect(providerSchema.safeParse({ name: 'X', type }).success).toBe(true);
      }
    });
  });
});

describe('validate', () => {
  it('returns { success: true, data } for valid input', () => {
    const result = validate(providerSchema, minimalProvider);
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ name: 'Codex CLI', type: 'cli' });
    expect(result.errors).toBeUndefined();
  });

  it('returns { success: false, errors: [{ path, message }] } for invalid input', () => {
    const result = validate(providerSchema, { type: 'magic' });
    expect(result.success).toBe(false);
    expect(Array.isArray(result.errors)).toBe(true);
    expect(result.errors.length).toBeGreaterThan(0);
    for (const e of result.errors) {
      expect(typeof e.path).toBe('string');
      expect(typeof e.message).toBe('string');
    }
    // name is missing and type is invalid — both should surface.
    const paths = result.errors.map(e => e.path);
    expect(paths).toContain('name');
    expect(paths).toContain('type');
  });

  it('joins a nested error path with dots', () => {
    // models must be an array of strings — a numeric element produces a path
    // like 'models.0'.
    const result = validate(providerSchema, { ...minimalProvider, models: [42] });
    expect(result.success).toBe(false);
    expect(result.errors.some(e => e.path === 'models.0')).toBe(true);
  });
});

describe('providerActiveSchema — PUT /api/providers/active (#2521)', () => {
  it('accepts a slug id and rejects empty/missing/non-string', () => {
    expect(validate(providerActiveSchema, { id: 'codex' }).success).toBe(true);
    expect(validate(providerActiveSchema, { id: 'claude-ollama-1' }).success).toBe(true);
    expect(validate(providerActiveSchema, { id: '' }).success).toBe(false);
    expect(validate(providerActiveSchema, {}).success).toBe(false);
    expect(validate(providerActiveSchema, { id: 5 }).success).toBe(false);
  });

  it('rejects reserved prototype keys so setActiveProvider cannot walk the prototype chain', () => {
    expect(validate(providerActiveSchema, { id: '__proto__' }).success).toBe(false);
    expect(validate(providerActiveSchema, { id: 'constructor' }).success).toBe(true); // a valid slug, but only matches an OWN provider key
    expect(validate(providerActiveSchema, { id: 'Codex' }).success).toBe(false); // uppercase disallowed
  });
});

describe('providerSchema.partial() — PUT /api/providers/:id (#2521)', () => {
  it('accepts a single-field update and rejects a bad enum/type', () => {
    expect(validate(providerSchema.partial(), { defaultModel: 'gpt-5' }).success).toBe(true);
    expect(validate(providerSchema.partial(), {}).success).toBe(true);
    expect(validate(providerSchema.partial(), { type: 'magic' }).success).toBe(false);
    expect(validate(providerSchema.partial(), { timeout: 'soon' }).success).toBe(false);
  });
});

describe('providerCreateSchema — declaring both execution modes of one harness', () => {
  const body = { name: 'Example Agent', type: 'cli', command: 'example' };

  it('never lets a mode vary a field the pairing rule compares', () => {
    // The invariant the whole feature rests on: a minted pair has to be one
    // `providerModeGroups` will GROUP. Widen the per-mode overrides to a key
    // that grouping compares — `envVars`, say — and each create silently mints
    // two unrelated routes instead of one harness, with nothing to report it.
    expect(PROVIDER_MODE_OVERRIDE_KEYS.filter(key => MODE_GROUPED_KEYS.includes(key))).toEqual([]);
    expect(PROVIDER_MODE_OVERRIDE_KEYS).not.toContain('command');
    // Same invariant from the other side: `expandModePair` DROPS these from the
    // TUI half, so listing a grouped key here would split the pair just as
    // surely as overriding one would.
    expect(CLI_ONLY_KEYS.filter(key => MODE_GROUPED_KEYS.includes(key))).toEqual([]);
    expect(CLI_ONLY_KEYS).not.toContain('command');
  });

  it('holds each mode to the same field rules as a single-mode create', () => {
    // Derived from `providerSchema.shape`, so a bound can only change for both.
    const withDelay = (tuiPromptDelayMs) =>
      validate(providerCreateSchema, { ...body, modes: { cli: {}, tui: { tuiPromptDelayMs } } }).success;
    expect(withDelay(3000)).toBe(true);
    expect(withDelay(10)).toBe(validate(providerSchema, { ...body, tuiPromptDelayMs: 10 }).success);
    expect(validate(providerCreateSchema, { ...body, modes: { cli: {}, tui: { endpoint: 'http://x' } } }).success).toBe(false);
  });

  it('requires both modes — declaring one is what `type` is for', () => {
    expect(validate(providerCreateSchema, { ...body, modes: { cli: {} } }).success).toBe(false);
    expect(validate(providerCreateSchema, body).success).toBe(true);
  });
});

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinPlatform } from '../lib/testHelper.js';

const TEST_STORE_PATH = join(tmpdir(), 'portos-mortal-loom-unit', 'MortalLoom.json');
let existsResult = true;
// Queue of return values for sequential existsSync() calls. When empty, falls
// back to `existsResult`. Used to simulate ENOENT races where the file exists
// at the first check but disappears before the second.
const existsQueue = [];
const readFileMock = vi.fn();
const statMock = vi.fn();
const writeFileMock = vi.fn();
const spawnMock = vi.fn();

const fixture = (fields = {}) => ({
  profile: { lifestyle: { smokingStatus: 'never', dietQuality: 'good', stressLevel: 'low', exerciseMinutesPerWeek: 0, sleepHoursPerNight: 8 } },
  alcoholDrinks: [], alcoholPresets: [], nicotineEntries: [], nicotinePresets: [], bloodTests: [], eyeExams: [], epigeneticTests: [],
  ...fields,
});
const nativeGoal = title => ({ id: randomUUID(), title, createdDate: '2026-01-01' });
const nativeDrink = name => ({ id: randomUUID(), name, date: '2024-06-02', oz: 10, abv: 5, count: 1 });

vi.mock('./mortalLoomCommit.js', async importOriginal => {
  const real = await importOriginal();
  return {
    ...real,
    inspectMortalLoomTarget: vi.fn(async () => {
      if (!existsResult) throw real.storeFailure('missing');
    }),
    commitMortalLoomRevision: vi.fn(async (path, _before, after) => writeFileMock(path, after.toString())),
    listMortalLoomSnapshots: vi.fn(async () => []),
    readMortalLoomCommitReceipt: vi.fn(async () => null),
    recordMortalLoomCommit: vi.fn(async () => {}),
  };
});

vi.mock('node:fs', async importOriginal => ({
  ...(await importOriginal()),
  existsSync: vi.fn(() => (existsQueue.length ? existsQueue.shift() : existsResult)),
}));

vi.mock('node:fs/promises', () => ({
  readFile: (...args) => readFileMock(...args),
  writeFile: (...args) => writeFileMock(...args),
  stat: (...args) => statMock(...args),
}));

vi.mock('../lib/childProcess.js', async importOriginal => ({
  ...(await importOriginal()),
  spawn: (...args) => spawnMock(...args),
}));

let settings = { mortalloom: { enabled: true } };
const settingsEvents = new EventEmitter();
vi.mock('./settings.js', () => ({
  getSettings: vi.fn(async () => settings),
  settingsEvents,
}));

vi.mock('../lib/fileUtils.js', () => ({
  safeJSONParse: vi.fn((raw, fallback) => {
    if (typeof raw !== 'string' || !raw) return fallback;
    try { return JSON.parse(raw); } catch { return fallback; }
  }),
  readJSONFile: vi.fn(async () => null),
  dataPath: (...segs) => `/mock/data/${segs.join('/')}`,
  ensureDir: vi.fn(async () => {}),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  // atomicWrite replaced the raw writeFile(JSON.stringify) sites (#1837); route
  // it through the mocked fs/promises.writeFile (writeFileMock) so the existing
  // writeFileMock.toHaveBeenCalled / JSON.parse(calls[0][1]) asserts keep working.
  atomicWrite: vi.fn(async (filePath, data) => {
    const payload = (typeof data === 'string' || Buffer.isBuffer(data)) ? data : JSON.stringify(data, null, 2);
    const { writeFile } = await import('node:fs/promises');
    return writeFile(filePath, payload);
  }),
}));

const store = await import('./mortalLoomStore.js');
// Same module instance mortalLoomStore.js imports (ESM singleton). The
// once-per-process "brctl missing" flag and the in-flight/dedupe state live
// here now, so reset them in the file-level beforeEach below for clean isolation
// across every describe block (not just the pinning/evicted ones).
const icloud = await import('../lib/icloudFile.js');
// Tests must not pay the 50ms+100ms retry backoff on every transient-error
// case. Zero delays keep the suite fast while still exercising the retry path.
// Set up + restore the original through beforeAll/afterAll so the mutation
// can't leak into other test files that import mortalLoomStore.js in the same
// Vitest worker (when isolation is disabled).
const ORIGINAL_RETRY_DELAYS = store.TRANSIENT_RETRY_DELAYS_MS;
beforeAll(() => store._setRetryDelaysForTest([0, 0]));
afterAll(() => store._setRetryDelaysForTest(ORIGINAL_RETRY_DELAYS));

beforeEach(() => {
  existsResult = true;
  existsQueue.length = 0;
  readFileMock.mockReset();
  statMock.mockReset();
  writeFileMock.mockReset();
  spawnMock.mockReset();
  icloud._resetICloudFileStateForTest(); // clears the shared brctl-missing flag + in-flight/dedupe state
  settings = { mortalloom: { enabled: true, path: TEST_STORE_PATH } };
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  // Restore every spy so the console.warn replacement above doesn't leak
  // into other test files (Vitest doesn't restoreMocks by default here).
  vi.restoreAllMocks();
});

describe('readStore', () => {
  it('returns null when the store is absent (readFile ENOENT)', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    existsResult = false;
    const result = await store.readStore();
    expect(result).toBeNull();
    expect(console.warn).not.toHaveBeenCalled(); // a missing store is normal, not warn-worthy
  });

  it('returns parsed data on success', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ goals: [{ id: 'g1' }] }));
    const result = await store.readStore();
    expect(result).toEqual({ goals: [{ id: 'g1' }] });
  });

  it('returns null and logs a warning on EAGAIN read failure', async () => {
    const err = Object.assign(new Error('Unknown system error -11: Unknown system error -11, read'), {
      code: 'EAGAIN',
      errno: -11,
      syscall: 'read',
    });
    readFileMock.mockRejectedValue(err);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('MortalLoom store unavailable (EAGAIN)')
    );
  });

  it('returns null on unknown errno without code', async () => {
    const err = Object.assign(new Error('Unknown system error -11, read'), { errno: -11 });
    readFileMock.mockRejectedValue(err);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('MortalLoom store unavailable (-11)')
    );
  });

  it('does not warn when file disappears between existsSync and readFile (ENOENT race)', async () => {
    const err = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    readFileMock.mockRejectedValue(err);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('returns null when the parsed JSON is a top-level array (unexpected shape)', async () => {
    // Every consumer expects { alcoholDrinks: [...], goals: [...], ... }.
    // A bare array slipping through would let callers misread "no fields
    // missing" as "store available," reporting empty counts. Treat as null.
    readFileMock.mockResolvedValue(JSON.stringify([{ id: 'a1' }, { id: 'a2' }]));
    const result = await store.readStore();
    expect(result).toBeNull();
  });

  it('returns null when the parsed JSON is a primitive', async () => {
    readFileMock.mockResolvedValue(JSON.stringify('legacy-string-blob'));
    const result = await store.readStore();
    expect(result).toBeNull();
  });
});

describe('mlArrayIfEnabled', () => {
  it('returns null when sync disabled', async () => {
    settings = { mortalloom: { enabled: false } };
    const result = await store.mlArrayIfEnabled('goals');
    expect(result).toBeNull();
    expect(readFileMock).not.toHaveBeenCalled();
  });

  it('returns null when store read fails transiently (regression: goals endpoint must not 500)', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('boom'), { code: 'EAGAIN' }));
    const result = await store.mlArrayIfEnabled('goals');
    expect(result).toBeNull();
  });

  it('returns array when present', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ goals: [{ id: 'g1' }, { id: 'g2' }] }));
    const result = await store.mlArrayIfEnabled('goals');
    expect(result).toEqual([{ id: 'g1' }, { id: 'g2' }]);
  });

  // #2742: under strict, "sync disabled" and "sync enabled but store unreadable"
  // must NOT share the null fall-through — the second is a failure a counting
  // caller has to surface as unavailable, not a fake 0.
  describe('strict distinguishes disabled from enabled-but-unreadable (#2742)', () => {
    it('returns null (no throw) when sync is disabled, even under strict', async () => {
      settings = { mortalloom: { enabled: false } };
      await expect(store.mlArrayIfEnabled('goals', { strict: true })).resolves.toBeNull();
      expect(readFileMock).not.toHaveBeenCalled();
    });

    it('returns null (no throw) when the store is genuinely absent, even under strict', async () => {
      // ENOENT: never written by either device → trustworthy empty.
      readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      existsResult = false;
      await expect(store.mlArrayIfEnabled('goals', { strict: true })).resolves.toBeNull();
    });

    it('throws when enabled but the store read fails (EACCES) under strict', async () => {
      readFileMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      await expect(store.mlArrayIfEnabled('goals', { strict: true }))
        .rejects.toThrow(/unreadable/i);
    });

    it('throws when enabled but the store is corrupt JSON under strict', async () => {
      readFileMock.mockResolvedValue('{"goals": [');
      await expect(store.mlArrayIfEnabled('goals', { strict: true }))
        .rejects.toThrow(/unreadable/i);
    });

    it('does NOT throw when the store is readable but simply lacks the key (legitimate empty)', async () => {
      // The semantic decision: a readable store with no `goals` array is "no such
      // records," not a failure — fall through to the local mirror as always.
      readFileMock.mockResolvedValue(JSON.stringify({ alcoholDrinks: [] }));
      await expect(store.mlArrayIfEnabled('goals', { strict: true })).resolves.toBeNull();
    });

    it('throws under strict when the key is PRESENT but not an array (corruption, not omitted)', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ goals: { not: 'an array' } }));
      await expect(store.mlArrayIfEnabled('goals', { strict: true }))
        .rejects.toThrow(/not an array/i);
    });

    it('non-strict treats a present-but-non-array key as null (fall through, unchanged)', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ goals: { not: 'an array' } }));
      await expect(store.mlArrayIfEnabled('goals')).resolves.toBeNull();
    });

    it('treats ENOENT as trustworthy-absent under strict regardless of sibling paths (#3716)', async () => {
      // The read path no longer probes for a pre-APFS `.MortalLoom.json.icloud`
      // sibling — that representation does not occur on supported macOS (measured:
      // zero placeholders across 223 iCloud containers holding 373 evicted files).
      // ENOENT is therefore an unqualified "no file," never a reclassify-to-
      // unreadable. Eviction cannot reach this branch: a dataless file keeps its
      // path and rejects with ICLOUD_NOT_MATERIALIZED instead.
      readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
      existsResult = true; // what the removed placeholder probe would have read as "present"
      await expect(store.mlArrayIfEnabled('goals', { strict: true })).resolves.toBeNull();
      expect(console.warn).not.toHaveBeenCalled();
    });

    it('non-strict swallows an unreadable store (unchanged): returns null', async () => {
      readFileMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      await expect(store.mlArrayIfEnabled('goals')).resolves.toBeNull();
    });
  });
});

describe('readDailyLogIfEnabled strict (#2742)', () => {
  it('throws when enabled but the store is unreadable', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(store.readDailyLogIfEnabled({ strict: true })).rejects.toThrow(/unreadable/i);
  });

  it('non-strict swallows the unreadable store and returns null (unchanged)', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
    await expect(store.readDailyLogIfEnabled()).resolves.toBeNull();
  });

  it('returns a real (empty) daily log when the store is readable but has no records', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ profile: {} }));
    const result = await store.readDailyLogIfEnabled({ strict: true });
    expect(result).toEqual({ entries: [], lastEntryDate: null });
  });

  it('throws under strict when a daily-log source is present but not an array', async () => {
    // A truthy non-array (e.g. a string) would otherwise degrade to an empty log.
    readFileMock.mockResolvedValue(JSON.stringify({ alcoholDrinks: 'nope' }));
    await expect(store.readDailyLogIfEnabled({ strict: true })).rejects.toThrow(/not an array/i);
  });

  it('non-strict composes an empty log from a wrong-typed source (unchanged)', async () => {
    readFileMock.mockResolvedValue(JSON.stringify({ alcoholDrinks: 'nope' }));
    const result = await store.readDailyLogIfEnabled();
    expect(result).toEqual({ entries: [], lastEntryDate: null });
  });
});

describe('updateStore', () => {
  it('serializes overlapping mutations so none is lost (#10097)', async () => {
    let disk = JSON.stringify(fixture({ goals: [] }));
    readFileMock.mockImplementation(async () => {
      const snap = disk;
      await new Promise(resolve => setTimeout(resolve, 5));
      return snap;
    });
    writeFileMock.mockImplementation(async (_p, payload) => { disk = payload; });
    await Promise.all(['a', 'b', 'c'].map(title => store.updateStore(s => s.goals.push(nativeGoal(title)))));
    expect(JSON.parse(disk).goals.map(g => g.title)).toEqual(['a', 'b', 'c']);
  });

  it('does not seed a fresh store when the file is missing', async () => {
    existsResult = false;
    await expect(store.updateStore(vi.fn())).rejects.toMatchObject({ code: 'MORTALLOOM_MISSING' });
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('refuses a file that disappears after inspection (ENOENT race)', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    await expect(store.updateStore(vi.fn())).rejects.toMatchObject({ code: 'MORTALLOOM_MISSING' });
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it('refuses an unreadable file and does not disclose its path', async () => {
    readFileMock.mockRejectedValue(Object.assign(new Error(TEST_STORE_PATH), { code: 'EAGAIN' }));
    const error = await store.updateStore(vi.fn()).catch(result => result);
    expect(error).toMatchObject({ code: 'MORTALLOOM_UNAVAILABLE' });
    expect(error.message).not.toContain(TEST_STORE_PATH);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it.each(['{not json', '[]', JSON.stringify(fixture({ goals: {} })), JSON.stringify(fixture({ goals: [{ id: 'goal-bad' }] }))])(
    'refuses corrupt native data without replacing it with an empty collection', async raw => {
      readFileMock.mockResolvedValue(raw);
      const mutator = vi.fn();
      await expect(store.updateStore(mutator)).rejects.toMatchObject({ code: 'MORTALLOOM_INVALID' });
      expect(mutator).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalled();
    },
  );

  it('does not republish a canonical file for a no-op', async () => {
    readFileMock.mockResolvedValue(JSON.stringify(fixture({ futureField: { keep: true } })));
    expect(await store.updateStore(() => 'unchanged')).toBe('unchanged');
    expect(writeFileMock).not.toHaveBeenCalled();
  });
});

describe('getStatus', () => {
  it('returns exists:false when file is missing', async () => {
    existsResult = false;
    const status = await store.getStatus();
    expect(status.exists).toBe(false);
    expect(status.size).toBe(0);
    expect(status.summary).toBeNull();
  });

  it('survives a transient stat/read failure with null summary and logs a warning', async () => {
    statMock.mockRejectedValue(Object.assign(new Error('boom'), { code: 'EAGAIN' }));
    const status = await store.getStatus();
    expect(status.exists).toBe(true);
    expect(status.size).toBe(0);
    expect(status.mtime).toBeNull();
    expect(status.summary).toBeNull();
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('MortalLoom status stat unavailable (EAGAIN)')
    );
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining(TEST_STORE_PATH)
    );
  });

  it('treats ENOENT during stat (file deleted after existsSync) as missing, not transient', async () => {
    statMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const status = await store.getStatus();
    expect(status.exists).toBe(false);
    expect(status.size).toBe(0);
    expect(status.mtime).toBeNull();
    expect(status.summary).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('treats ENOENT during readFile (file deleted after successful stat) as missing, not phantom', async () => {
    statMock.mockResolvedValue({ size: 42, mtime: new Date('2026-01-01T00:00:00Z') });
    readFileMock.mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    const status = await store.getStatus();
    expect(status.exists).toBe(false);
    expect(status.size).toBe(0);
    expect(status.mtime).toBeNull();
    expect(status.summary).toBeNull();
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('returns null summary when file parses as a top-level array (unexpected shape)', async () => {
    statMock.mockResolvedValue({ size: 16, mtime: new Date('2026-01-01T00:00:00Z') });
    readFileMock.mockResolvedValue(JSON.stringify([{ id: 'a1' }, { id: 'a2' }]));
    const status = await store.getStatus();
    expect(status.exists).toBe(true);
    expect(status.size).toBe(16);
    expect(status.summary).toBeNull();
  });

  it('returns counts when file readable', async () => {
    statMock.mockResolvedValue({ size: 42, mtime: new Date('2026-01-01T00:00:00Z') });
    readFileMock.mockResolvedValue(JSON.stringify(fixture({
      goals: [nativeGoal('Example')],
      alcoholDrinks: [nativeDrink('Example'), nativeDrink('Another example')],
    })));
    const status = await store.getStatus();
    expect(status.exists).toBe(true);
    expect(status.size).toBe(42);
    expect(status.summary.goals).toBe(1);
    expect(status.summary.alcoholDrinks).toBe(2);
    expect(status.summary.hasProfile).toBe(true);
  });
});

describe('readStore — EBUSY / EIO retry (bird daemon contention)', () => {
  it('retries on EBUSY and succeeds on a later attempt', async () => {
    const transient = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    readFileMock.mockRejectedValueOnce(transient);
    readFileMock.mockResolvedValueOnce(JSON.stringify({ goals: [{ id: 'busy-recovered' }] }));

    const result = await store.readStore();

    expect(result).toEqual({ goals: [{ id: 'busy-recovered' }] });
    expect(readFileMock).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('retries on EIO and succeeds on a later attempt', async () => {
    const transient = Object.assign(new Error('EIO'), { code: 'EIO' });
    readFileMock.mockRejectedValueOnce(transient);
    readFileMock.mockResolvedValueOnce(JSON.stringify({ goals: [{ id: 'eio-recovered' }] }));

    const result = await store.readStore();

    expect(result).toEqual({ goals: [{ id: 'eio-recovered' }] });
    expect(readFileMock).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('exhausts retries on persistent EBUSY (3 attempts total) and warns once', async () => {
    const transient = Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    readFileMock.mockRejectedValue(transient);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(readFileMock).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('MortalLoom store unavailable (EBUSY)'));
  });

  it('exhausts retries on persistent EIO (3 attempts total) and warns once', async () => {
    const transient = Object.assign(new Error('EIO'), { code: 'EIO' });
    readFileMock.mockRejectedValue(transient);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(readFileMock).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('MortalLoom store unavailable (EIO)'));
  });
});

describe('readStore — EAGAIN retry', () => {
  it('retries on transient EAGAIN and succeeds when a later attempt resolves', async () => {
    // First attempt: EAGAIN (iCloud coordination lock). Second attempt: success.
    // Without retry, the dashboard's proactive-alerts poll would surface stale
    // data + a warning every 2 minutes when iCloud is mid-coordination.
    const transient = Object.assign(new Error('EAGAIN'), { code: 'EAGAIN', errno: -11 });
    readFileMock.mockRejectedValueOnce(transient);
    readFileMock.mockResolvedValueOnce(JSON.stringify({ goals: [{ id: 'recovered' }] }));

    const result = await store.readStore();

    expect(result).toEqual({ goals: [{ id: 'recovered' }] });
    expect(readFileMock).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('does not retry on ENOENT — file-not-found is not a transient', async () => {
    const enoent = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    readFileMock.mockRejectedValueOnce(enoent);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('exhausts retries on persistent EAGAIN (3 attempts total) and warns once', async () => {
    const transient = Object.assign(new Error('EAGAIN'), { code: 'EAGAIN', errno: -11 });
    readFileMock.mockRejectedValue(transient);

    const result = await store.readStore();

    expect(result).toBeNull();
    expect(readFileMock).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe('initMortalLoomStore — brctl pinning', () => {
  // The pin now delegates to icloudFile.requestMaterialization, which only spawns
  // `brctl download` for genuinely healable iCloud paths (a path inside
  // `/Library/Mobile Documents/`). Use REAL ubiquity paths here — the ordinary
  // `/icloud/...` fixture the rest of this suite uses is deliberately NOT a
  // ubiquity path, so it would be (correctly) declined and never spawn. The
  // literal `/Library/Mobile Documents/` substring makes isHealablePath resolve
  // without a `realpath` (fs is mocked here), so these paths spawn as expected.
  const ubiq = (name) => join(tmpdir(), `portos-mortal-loom-unit/Library/Mobile Documents/iCloud~net~example~App/Documents/${name}`);

  const makeFakeChild = () => {
    const handlers = {};
    const child = {
      on: vi.fn(function (evt, cb) { handlers[evt] = cb; return child; }),
      unref: vi.fn(),
      _emit: (evt, ...args) => handlers[evt]?.(...args),
    };
    return child;
  };

  // process.platform overrides aren't restored by vi.restoreAllMocks(). Each
  // case here pins its own platform and parks the restore, which afterEach runs
  // so an assertion failure can't leak the mutated platform into unrelated test
  // files (mirrors the updateExecutor.test.js pattern).
  let restorePlatform = () => {};
  beforeEach(() => {
    settingsEvents.removeAllListeners('settings:updated');
    store._resetMortalLoomInitForTest();
    // The shared icloudFile state (including the once-per-process "brctl missing"
    // flag folded from the store's old local flag) is reset in the file-level
    // beforeEach above, so every block — this one included — starts clean.
    restorePlatform = () => {};
  });
  afterEach(() => restorePlatform());

  it('spawns brctl download when sync is enabled (darwin only)', async () => {
    // Force darwin so the platform guard doesn't short-circuit the test.
    restorePlatform = pinPlatform('darwin');

    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };

    await store.initMortalLoomStore();

    // Spawn options must include detached:true so the child doesn't keep the
    // Node process alive on shutdown; unref() is the matching half of the
    // pattern. Without both, a slow brctl download blocks process exit.
    expect(spawnMock).toHaveBeenCalledWith(
      'brctl',
      ['download', ubiq('MortalLoom.json')],
      expect.objectContaining({ detached: true, stdio: 'ignore' })
    );
    expect(child.unref).toHaveBeenCalledTimes(1);
  });

  it('re-pins when settings:updated flips enabled on with a new path', async () => {
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    const initialCalls = spawnMock.mock.calls.length;

    // Same path: deduped, no new spawn.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock.mock.calls.length).toBe(initialCalls);

    // New path: re-pins.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('other/MortalLoom.json') } });
    expect(spawnMock).toHaveBeenLastCalledWith('brctl', ['download', ubiq('other/MortalLoom.json')], expect.any(Object));
  });

  it('no-ops on non-darwin platforms (init pin AND settings-change re-pin both guarded)', async () => {
    // Earlier this test only emitted settings:updated without calling
    // initMortalLoomStore(), so the listener was never attached and the
    // assertion passed for the wrong reason. Fix: call init() so the listener
    // IS attached and the platform guard inside pinAgainstEviction is the
    // thing under test on both the immediate-pin and the event-driven path.
    restorePlatform = pinPlatform('linux');

    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).not.toHaveBeenCalled();

    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('attaches the settings:updated listener even when getSettings throws during init', async () => {
    // Regression: if isMortalLoomEnabled() rejects (transient settings.json
    // read failure at boot), the listener must STILL be attached so a later
    // settings:updated event can re-pin. Earlier code set initialized=true
    // and ran the await BEFORE attaching the listener, so a throw left the
    // listener gone forever.
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    const { getSettings } = await import('./settings.js');
    getSettings.mockRejectedValueOnce(new Error('settings.json read failed'));

    await expect(store.initMortalLoomStore()).rejects.toThrow('settings.json read failed');
    expect(spawnMock).not.toHaveBeenCalled();

    // Listener was attached before the failing await, so a later event still
    // fires pinAgainstEviction.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledWith('brctl', ['download', ubiq('MortalLoom.json')], expect.any(Object));
  });

  it('reads settings exactly once during init (no half-fail window)', async () => {
    // Regression: an earlier shape called isMortalLoomEnabled() and then
    // resolvePath() — each invoking getSettings() — so init read settings
    // twice. A transient failure on the second read could skip the boot
    // pin even though the first read confirmed sync enabled. Reading once
    // and deriving both fields collapses the partial-failure window.
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    const { getSettings } = await import('./settings.js');
    // Other tests in this file accumulate calls on the shared getSettings
    // mock — clear before asserting count to isolate this test's call pattern.
    getSettings.mockClear();
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };

    await store.initMortalLoomStore();

    expect(getSettings).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith('brctl', ['download', ubiq('MortalLoom.json')], expect.any(Object));
  });

  it('retries the initial pin on a subsequent call when the first attempt threw', async () => {
    // Regression for the listenerAttached/didInitialPin split: if
    // isMortalLoomEnabled() rejects, didInitialPin must stay false so a
    // subsequent initMortalLoomStore() call can retry the pin. The listener
    // must NOT be re-attached (otherwise events fire twice).
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    const { getSettings } = await import('./settings.js');
    getSettings.mockRejectedValueOnce(new Error('settings.json read failed'));

    await expect(store.initMortalLoomStore()).rejects.toThrow('settings.json read failed');
    expect(spawnMock).not.toHaveBeenCalled();

    // Second call: getSettings recovers, initial pin proceeds.
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnMock).toHaveBeenCalledWith('brctl', ['download', ubiq('MortalLoom.json')], expect.any(Object));

    // Listener was attached on the first call, not the second — emitting once
    // must fire pinAgainstEviction once, not twice.
    spawnMock.mockClear();
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('other/MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it('re-pins after a disable → re-enable cycle with the same path', async () => {
    // Without resetting the dedup cache on disable, toggling sync off then
    // back on (without changing the path) silently no-ops. Settings.json
    // listeners must clear `lastPinnedPath` on disable so a subsequent
    // enable with the same path materializes again.
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // User disables sync — no spawn, but the dedup cache must clear.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: false, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Re-enable with the SAME path — should re-spawn brctl, not be deduped.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenLastCalledWith('brctl', ['download', ubiq('MortalLoom.json')], expect.any(Object));
  });

  it('clears lastPinnedPath when brctl is signal-killed so a later event can retry', async () => {
    restorePlatform = pinPlatform('darwin');

    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Simulate signal-kill: exit handler fires with code=null, signal='SIGTERM'.
    // Earlier code skipped the cache-clear in this branch, so the dedup cache
    // would stay poisoned and a subsequent settings:updated for the same path
    // would no-op forever.
    child._emit('exit', null, 'SIGTERM');
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('does not re-spawn brctl on unrelated settings:updated while a non-zero exit is backing off', async () => {
    restorePlatform = pinPlatform('darwin');
    const child = makeFakeChild();
    spawnMock.mockReturnValue(child);
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    child._emit('exit', 1, null);
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    // A different path is not backed off.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('other.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('warns once when brctl is missing, then dedupes on subsequent settings changes', async () => {
    // Regression: the brctl pin comment promised "we just log and rely on the
    // retry path" but the error handler silently swallowed ENOENT entirely.
    // Operators in a sandboxed darwin env had no signal that pinning was a
    // no-op. Now we surface ENOENT once per process, then dedupe via
    // brctlMissingWarned so settings churn doesn't spam the same warning.
    restorePlatform = pinPlatform('darwin');

    const child1 = makeFakeChild();
    const child2 = makeFakeChild();
    spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();

    // First brctl process fires error with ENOENT.
    child1._emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenLastCalledWith(
      expect.stringContaining('brctl not found on PATH')
    );

    // Re-emit settings:updated with a DIFFERENT path so dedupe doesn't gate.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('other.json') } });
    child2._emit('error', Object.assign(new Error('not found'), { code: 'ENOENT' }));
    // No second warning — the missing-binary dedupe held.
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('stale-child error does not clear the cache for the current path', async () => {
    // Regression: error/exit handlers previously cleared lastPinnedPath
    // unconditionally. If a newer pinAgainstEviction() had already spawned a
    // second child for a different path, the older child's error would null
    // the cache for the *current* path, defeating dedupe and causing a
    // spurious re-spawn on the next settings:updated for the same current
    // path. Capturing `path` in the closure and comparing before clearing
    // confines each handler's cache invalidation to its own path.
    restorePlatform = pinPlatform('darwin');

    const child1 = makeFakeChild();
    const child2 = makeFakeChild();
    spawnMock.mockReturnValueOnce(child1).mockReturnValueOnce(child2);
    settings = { mortalloom: { enabled: true, path: ubiq('A.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).toHaveBeenCalledTimes(1);

    // Newer pin for path B kicks off (e.g. user changed path before A's
    // child finished). Cache now points to B, child2 is in flight.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('B.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);

    // Stale child1 finally errors. Must NOT clear the B cache.
    child1._emit('error', Object.assign(new Error('boom'), { code: 'EAGAIN' }));

    // Re-emit settings:updated for B — dedupe should still hold (no spawn).
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('B.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
  });

  it('a superseded pin for the SAME path does not clear the current pin (A → B → A)', async () => {
    // Path alone can't tell two children for the same path apart: with an
    // A → B → A settings churn, the FIRST A child is still in flight when the
    // second A pin starts. A path-only guard would let the first A child's late
    // failure clear the second A pin's sticky state, so the next settings:updated
    // for A would wrongly spawn a duplicate. The per-attempt generation guard
    // confines each failure's cache-clear to the pin that is still current.
    restorePlatform = pinPlatform('darwin');

    const childA1 = makeFakeChild();
    const childB = makeFakeChild();
    const childA2 = makeFakeChild();
    spawnMock.mockReturnValueOnce(childA1).mockReturnValueOnce(childB).mockReturnValueOnce(childA2);
    settings = { mortalloom: { enabled: true, path: ubiq('A.json') } };
    await store.initMortalLoomStore();                                                                 // childA1 (gen 1)
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('B.json') } });  // childB  (gen 2)
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('A.json') } });  // childA2 (gen 3), sticky = A
    expect(spawnMock).toHaveBeenCalledTimes(3);

    // The FIRST A child now fails — it is superseded, so it must NOT clear the
    // sticky path that belongs to the live second A pin.
    childA1._emit('exit', 1, null);

    // Re-emit A: still deduped by childA2's intact sticky, so no fourth spawn.
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('A.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(3);
  });

  it('tolerates non-string path in settings without throwing in the listener', async () => {
    // Regression: settings.json is shallow-merged and not schema-validated, so
    // mortalloom.path can land as a number / array / object. Calling .trim()
    // on a non-string throws — and an unhandled throw inside the EventEmitter
    // listener can crash the process. Listener must normalize via type-check.
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    spawnMock.mockClear();

    // Each non-string shape must be tolerated and fall back to the default
    // path rather than throwing.
    expect(() => {
      settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: 42 } });
    }).not.toThrow();
    expect(() => {
      settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ['x'] } });
    }).not.toThrow();
    expect(() => {
      settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: { wrapped: '/x' } } });
    }).not.toThrow();
    expect(() => {
      settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: null } });
    }).not.toThrow();
  });

  it('does not spawn brctl for a non-iCloud (non-healable) configured path', async () => {
    // The shared helper only spawns `brctl download` for genuinely healable iCloud
    // paths. A configured path outside `/Library/Mobile Documents/` (here the
    // suite's ordinary `/icloud/...` fixture, which isHealablePath declines) must
    // not be handed a doomed download.
    restorePlatform = pinPlatform('darwin');

    spawnMock.mockReturnValue(makeFakeChild());
    settings = { mortalloom: { enabled: true, path: TEST_STORE_PATH } };
    await store.initMortalLoomStore();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('clears the sticky path when the helper declines to spawn, so the same path can retry', async () => {
    // Regression for the `if (!spawned && lastPinnedPath === path) lastPinnedPath = null`
    // guard: when requestMaterialization declines (here a synchronous spawn failure —
    // EMFILE — but equally a path that is non-healable at boot and healable once its
    // ubiquity container syncs in), the pin must NOT leave its sticky path set, or the
    // SAME path would be deduped as "already pinned" forever and never retry.
    restorePlatform = pinPlatform('darwin');

    // First spawn throws → the helper catches it and returns false (declined).
    spawnMock.mockImplementationOnce(() => { throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); });
    settings = { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } };
    await store.initMortalLoomStore();
    expect(spawnMock).toHaveBeenCalledTimes(1); // attempted, threw — nothing in flight

    // A later settings:updated for the SAME path must re-attempt (not be deduped).
    spawnMock.mockReturnValue(makeFakeChild());
    settingsEvents.emit('settings:updated', { mortalloom: { enabled: true, path: ubiq('MortalLoom.json') } });
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock).toHaveBeenLastCalledWith('brctl', ['download', ubiq('MortalLoom.json')], expect.any(Object));
  });

  it('skips boot watcher and brctl pinning when health feature is disabled, while keeping isMortalLoomEnabled true', async () => {
    vi.useFakeTimers();
    restorePlatform = pinPlatform('darwin');
    spawnMock.mockReturnValue(makeFakeChild());
    readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [] }));
    const storePath = ubiq('MortalLoom.json');
    settings = {
      mortalloom: { enabled: true, path: storePath },
      instanceFeatures: { health: { enabled: false } },
    };

    try {
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(spawnMock).not.toHaveBeenCalled();
      expect(readFileMock).not.toHaveBeenCalled();
      expect(statMock).not.toHaveBeenCalled();
      // Direct settings navigation stays intact even while the health feature is off.
      expect(await store.isMortalLoomEnabled()).toBe(true);
    } finally {
      store._resetMortalLoomInitForTest();
      vi.useRealTimers();
    }
  });

  it('fails closed on boot when instanceFeatures.health is malformed', async () => {
    vi.useFakeTimers();
    restorePlatform = pinPlatform('darwin');
    spawnMock.mockReturnValue(makeFakeChild());
    readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [] }));
    settings = {
      mortalloom: { enabled: true, path: ubiq('MortalLoom.json') },
      instanceFeatures: { health: { enabled: 'false' } },
    };

    try {
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(spawnMock).not.toHaveBeenCalled();
      expect(readFileMock).not.toHaveBeenCalled();
    } finally {
      store._resetMortalLoomInitForTest();
      vi.useRealTimers();
    }
  });

  it('clears the watcher and pin cache immediately when health is disabled, and restarts both on re-enable', async () => {
    vi.useFakeTimers();
    restorePlatform = pinPlatform('darwin');
    spawnMock.mockReturnValue(makeFakeChild());
    const storePath = ubiq('MortalLoom.json');
    settings = { mortalloom: { enabled: true, path: storePath } };
    const { meatspaceEvents } = await import('./meatspace/meatspaceEvents.js');
    const changed = vi.fn();
    meatspaceEvents.on('changed', changed);

    try {
      statMock.mockResolvedValue({ ino: 1, size: 40, blocks: 8, mtimeMs: 1000, mtime: new Date(1000) });
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [] }));
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(spawnMock).toHaveBeenLastCalledWith('brctl', ['download', storePath], expect.any(Object));

      // Disable the health instance feature without turning mortalloom.enabled off:
      // watcher stops immediately and brctl pinning is skipped even if path changes.
      settingsEvents.emit('settings:updated', {
        mortalloom: { enabled: true, path: storePath },
        instanceFeatures: { health: { enabled: false } },
      });
      changed.mockClear();
      const readsAfterDisable = readFileMock.mock.calls.length;
      const statsAfterDisable = statMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readFileMock).toHaveBeenCalledTimes(readsAfterDisable);
      expect(statMock).toHaveBeenCalledTimes(statsAfterDisable);
      expect(changed).not.toHaveBeenCalled();
      expect(spawnMock).toHaveBeenCalledTimes(1);

      // Path change while health remains disabled must still not start watching or pin.
      settingsEvents.emit('settings:updated', {
        mortalloom: { enabled: true, path: ubiq('other/MortalLoom.json') },
        instanceFeatures: { health: { enabled: false } },
      });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      expect(readFileMock).toHaveBeenCalledTimes(readsAfterDisable);

      // Re-enable health with the original path: watcher restarts and brctl re-pins
      // (confirming lastPinnedPath was reset when health was disabled).
      statMock.mockResolvedValue({ ino: 2, size: 50, blocks: 8, mtimeMs: 2000, mtime: new Date(2000) });
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [] }));
      settingsEvents.emit('settings:updated', {
        mortalloom: { enabled: true, path: storePath },
        instanceFeatures: { health: { enabled: true } },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(spawnMock).toHaveBeenCalledTimes(2);
      expect(spawnMock).toHaveBeenLastCalledWith('brctl', ['download', storePath], expect.any(Object));
      expect(readFileMock.mock.calls.length).toBeGreaterThan(readsAfterDisable);

      // Subsequent external edit is detected by the restarted 10s watcher.
      changed.mockClear();
      statMock.mockResolvedValue({ ino: 3, size: 80, blocks: 8, mtimeMs: 3000, mtime: new Date(3000) });
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [{ date: '2026-01-01', weightLbs: 170 }] }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(changed).toHaveBeenCalledExactlyOnceWith({ resources: ['body'] });
    } finally {
      store._resetMortalLoomInitForTest();
      meatspaceEvents.off('changed', changed);
      vi.useRealTimers();
    }
  });
});

// =============================================================================
// Evicted (dataless) iCloud store — #3704
// =============================================================================
//
// Regression cover for the incident where a dataless MortalLoom.json blocked
// four libuv threadpool threads in an uncancellable read(2) and took the entire
// UI offline (express.static could no longer serve the client bundle). The fix
// is in server/lib/icloudFile.js: screen with stat() and refuse the read.
//
// These tests use a REAL ubiquity-container path — the guard is deliberately
// scoped to `/Library/Mobile Documents/` so it can't misfire on the ordinary
// `/icloud/...` fixture path the rest of this suite uses.
describe('evicted (dataless) iCloud store', () => {
  const UBIQUITY_PATH = join(tmpdir(), 'portos-mortal-loom-unit/Library/Mobile Documents/iCloud~net~example~App/Documents/MortalLoom.json');
  // Dataless: real byte length, zero blocks allocated locally.
  const DATALESS_STATS = { size: 503098, blocks: 0, mtime: new Date('2026-08-08T14:35:00Z') };
  let platformSpy;

  function fakeBrctlChild() {
    const handlers = {};
    return {
      unref: vi.fn(),
      on(event, cb) { handlers[event] = cb; return this; },
      emit(event, ...args) { handlers[event]?.(...args); },
    };
  }

  beforeEach(async () => {
    platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    settings = { mortalloom: { enabled: true, path: UBIQUITY_PATH } };
    statMock.mockResolvedValue(DATALESS_STATS);
    spawnMock.mockReturnValue(fakeBrctlChild());
    const icloud = await import('../lib/icloudFile.js');
    icloud._resetICloudFileStateForTest();
  });

  afterEach(() => {
    platformSpy.mockRestore();
    vi.useRealTimers();
  });

  it('never issues a readFile against the evicted store', async () => {
    // THE regression assertion: pre-fix this called readFile and (on a real
    // wedged iCloud) never returned, stranding a threadpool thread forever.
    await store.readStore();
    expect(readFileMock).not.toHaveBeenCalled();
  });

  it('shares the wait for a queued download across concurrent strict requests', async () => {
    vi.useFakeTimers();
    const child = fakeBrctlChild();
    spawnMock.mockReturnValue(child);
    setTimeout(() => child.emit('exit', 0), 40);
    setTimeout(() => {
      expect(readFileMock).not.toHaveBeenCalled();
      statMock.mockResolvedValue({ ...DATALESS_STATS, blocks: 984 });
      readFileMock.mockResolvedValue(JSON.stringify({ goals: [{ id: 'synced' }], profile: {} }));
    }, 350);
    const [goals, profile, daily] = await Promise.all([
      store.mlArrayIfEnabled('goals', { strict: true }),
      store.mlGetProfileIfEnabled({ strict: true }),
      store.readDailyLogIfEnabled({ strict: true }),
      vi.advanceTimersByTimeAsync(1500),
    ]);
    expect(goals).toEqual([{ id: 'synced' }]);
    expect(profile).toEqual({});
    expect(daily.entries).toEqual([]);
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(readFileMock).toHaveBeenCalledTimes(1);
  });

  it('bounds strict reads and reports pending sync, never a trustworthy empty or a server fault', async () => {
    vi.useFakeTimers();
    await Promise.all([
      expect(store.mlArrayIfEnabled('goals', { strict: true })).rejects.toMatchObject({
        status: 409, code: 'MORTALLOOM_NOT_CURRENT', message: expect.stringMatching(/wait for iCloud/i),
      }),
      vi.advanceTimersByTimeAsync(1500),
    ]);
    await expect(store.mlArrayIfEnabled('goals')).resolves.toBeNull();
    expect(readFileMock).not.toHaveBeenCalled();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('never falls back to local goals if the known file disappears on the guarded retry', async () => {
    vi.useFakeTimers();
    statMock.mockResolvedValueOnce(DATALESS_STATS).mockResolvedValue({ ...DATALESS_STATS, blocks: 984 });
    readFileMock.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
    await Promise.all([
      expect(store.mlArrayIfEnabled('goals', { strict: true })).rejects.toMatchObject({ code: 'MORTALLOOM_NOT_CURRENT' }),
      vi.advanceTimersByTimeAsync(1500),
    ]);
    expect(readFileMock).toHaveBeenCalledTimes(1);
  });

  it('refreshes subscribers once after a failed request even if iCloud restores the same file between ticks', async () => {
    vi.useFakeTimers();
    store._resetMortalLoomInitForTest();
    settingsEvents.removeAllListeners();
    const { dashboardEvents } = await import('./dashboardEvents.js');
    const changed = vi.fn();
    dashboardEvents.on('goals:changed', changed);
    const local = { ...DATALESS_STATS, blocks: 984, ino: 1, mtimeMs: 1000 };
    try {
      statMock.mockResolvedValue(local);
      readFileMock.mockResolvedValue(JSON.stringify({ goals: [{ id: 'same' }] }));
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(0);
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      statMock.mockResolvedValue({ ...local, blocks: 0 });
      await Promise.all([
        expect(store.mlArrayIfEnabled('goals', { strict: true })).rejects.toMatchObject({ code: 'MORTALLOOM_NOT_CURRENT' }),
        vi.advanceTimersByTimeAsync(1500),
      ]);
      expect(changed).not.toHaveBeenCalled();
      statMock.mockResolvedValue(local);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(changed).toHaveBeenCalledTimes(1);
      expect(readFileMock).toHaveBeenCalledTimes(2);
    } finally {
      store._resetMortalLoomInitForTest();
      settingsEvents.removeAllListeners();
      dashboardEvents.off('goals:changed', changed);
    }
  });

  it('kicks a background brctl download so the next read can succeed', async () => {
    await store.readStore();
    expect(spawnMock).toHaveBeenCalledWith(
      'brctl',
      ['download', UBIQUITY_PATH],
      expect.objectContaining({ detached: true })
    );
  });

  it('reports the file in getStatus with a null summary, without reading it', async () => {
    const status = await store.getStatus();
    expect(status.exists).toBe(true);
    expect(status.size).toBe(503098);
    expect(status.summary).toBeNull();
    expect(readFileMock).not.toHaveBeenCalled();
  });

  it('reads normally once iCloud materializes the file', async () => {
    statMock.mockResolvedValue({ size: 40, blocks: 8, mtime: new Date() });
    readFileMock.mockResolvedValue(JSON.stringify({ goals: [{ id: 'A' }] }));

    const result = await store.readStore();
    expect(result).toEqual({ goals: [{ id: 'A' }] });
    expect(readFileMock).toHaveBeenCalledWith(UBIQUITY_PATH, 'utf-8');
  });
});

describe('overview invalidation from MortalLoom', () => {
  it('emits the changed collection only after persistence and suppresses failed writes', async () => {
    const { meatspaceEvents } = await import('./meatspace/meatspaceEvents.js');
    const changed = vi.fn();
    meatspaceEvents.on('changed', changed);
    try {
      readFileMock.mockResolvedValue(JSON.stringify(fixture()));
      let persist;
      writeFileMock.mockImplementationOnce(() => new Promise(resolve => { persist = resolve; }));
      const writing = store.mlPush('bloodTests', { date: '2026-01-01', markers: { example: 1 } });
      await vi.waitFor(() => expect(persist).toBeTypeOf('function'));
      expect(changed).not.toHaveBeenCalled();
      persist();
      await writing;
      expect(changed).toHaveBeenCalledWith({ resources: ['blood'] });
      changed.mockClear();
      writeFileMock.mockRejectedValueOnce(new Error('write failed'));
      await expect(store.mlPush('bloodTests', { date: '2026-01-02', markers: {} })).rejects.toThrow('write failed');
      expect(changed).not.toHaveBeenCalled();
    } finally { meatspaceEvents.off('changed', changed); }
  });

  it('skips read/parse on 10s ticks while the file stamp is unchanged and reloads when it changes', async () => {
    vi.useFakeTimers();
    store._resetMortalLoomInitForTest();
    settingsEvents.removeAllListeners();
    const { meatspaceEvents } = await import('./meatspace/meatspaceEvents.js');
    const changed = vi.fn();
    meatspaceEvents.on('changed', changed);
    const stamp = (ino) => ({ ino, size: 40, blocks: 8, mtimeMs: 1000, mtime: new Date(1000) });
    try {
      statMock.mockResolvedValue(stamp(1));
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [] }));
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(0);
      const baseline = readFileMock.mock.calls.length;
      changed.mockClear();
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [{ date: '2026-01-01', weightLbs: 170 }] }));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readFileMock).toHaveBeenCalledTimes(baseline);
      expect(changed).not.toHaveBeenCalled();
      // Atomic replacement by iCloud gives the file a new inode.
      statMock.mockResolvedValue(stamp(2));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(readFileMock.mock.calls.length).toBeGreaterThan(baseline);
      expect(changed).toHaveBeenCalledExactlyOnceWith({ resources: ['body'] });
    } finally {
      store._resetMortalLoomInitForTest();
      settingsEvents.removeAllListeners();
      meatspaceEvents.off('changed', changed);
      vi.useRealTimers();
    }
  });

  it('uses one watcher, detects external edits, retries failed reads and stops when disabled', async () => {
    vi.useFakeTimers();
    store._resetMortalLoomInitForTest();
    settingsEvents.removeAllListeners();
    const { meatspaceEvents } = await import('./meatspace/meatspaceEvents.js');
    const { dashboardEvents } = await import('./dashboardEvents.js');
    const goalsChanged = vi.fn();
    dashboardEvents.on('goals:changed', goalsChanged);
    const changed = vi.fn();
    meatspaceEvents.on('changed', changed);
    try {
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [], goals: [] }));
      await store.initMortalLoomStore();
      await store.initMortalLoomStore();
      await vi.advanceTimersByTimeAsync(0);
      changed.mockClear();
      goalsChanged.mockClear();
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [{ date: '2026-01-01', weightLbs: 170 }], goals: [{ id: 'example-goal' }] }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(changed).toHaveBeenCalledExactlyOnceWith({ resources: ['body'] });
      expect(goalsChanged).toHaveBeenCalledTimes(1);
      changed.mockClear();
      goalsChanged.mockClear();
      readFileMock.mockRejectedValueOnce(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(changed).not.toHaveBeenCalled();
      expect(goalsChanged).not.toHaveBeenCalled();
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [{ date: '2026-01-01', weightLbs: 172 }] }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(changed).toHaveBeenCalledExactlyOnceWith({ resources: ['body'] });
      expect(goalsChanged).toHaveBeenCalledTimes(1);
      // A synced birth date alone moves goal horizons.
      goalsChanged.mockClear();
      readFileMock.mockResolvedValue(JSON.stringify({ bodyEntries: [{ date: '2026-01-01', weightLbs: 172 }], profile: { birthDate: '1990-03-01' } }));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(goalsChanged).toHaveBeenCalledTimes(1);
      settingsEvents.emit('settings:updated', { mortalloom: { enabled: false } });
      changed.mockClear();
      goalsChanged.mockClear();
      const reads = readFileMock.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readFileMock).toHaveBeenCalledTimes(reads);
      expect(changed).not.toHaveBeenCalled();
      expect(goalsChanged).not.toHaveBeenCalled();
    } finally {
      store._resetMortalLoomInitForTest();
      settingsEvents.removeAllListeners();
      meatspaceEvents.off('changed', changed);
      dashboardEvents.off('goals:changed', goalsChanged);
      vi.useRealTimers();
    }
  });
});


it('atomically guards dated event edits and deletes after a date move while preserving ordinary ID callers', async () => {
  const row = nativeDrink('Example');
  let persisted = fixture({ alcoholDrinks: [row] });
  readFileMock.mockImplementation(async () => JSON.stringify(persisted));
  writeFileMock.mockImplementation(async (_path, content) => { persisted = JSON.parse(content); });
  expect(await store.mlPatchById('alcoholDrinks', row.id, { name: 'Wrong' }, { expectedDate: '2024-06-01' })).toBeNull();
  expect(await store.mlRemoveById('alcoholDrinks', row.id, { expectedDate: '2024-06-01' })).toBeNull();
  expect(persisted.alcoholDrinks).toEqual([row]);
  expect(await store.mlPatchById('alcoholDrinks', row.id, { name: 'Updated' }, { expectedDate: '2024-06-02' })).toMatchObject({ name: 'Updated' });
  expect(await store.mlRemoveById('alcoholDrinks', row.id)).toMatchObject({ id: row.id, name: 'Updated' });
  expect(persisted.alcoholDrinks).toEqual([]);
});

it('clears blood-pressure fields the date upsert would skip when passed null', async () => {
  const [id1, id2] = [randomUUID(), randomUUID()];
  let persisted = fixture({
    healthMetrics: [
      { id: id1, date: '2026-04-02', bloodPressureSystolic: 118, bloodPressureDiastolic: 76, heartRate: 60 },
      { id: id2, date: '2026-04-03', bloodPressureSystolic: 120, bloodPressureDiastolic: 80 },
    ],
  });
  readFileMock.mockImplementation(async () => JSON.stringify(persisted));
  writeFileMock.mockImplementation(async (_path, content) => { persisted = JSON.parse(content); });
  await store.mlUpsertHealthMetricByDate('2026-04-02', { bloodPressureSystolic: null, bloodPressureDiastolic: null });
  expect(persisted.healthMetrics.find(row => row.date === '2026-04-02')).toMatchObject({
    bloodPressureSystolic: 118, bloodPressureDiastolic: 76, heartRate: 60,
  });
  expect(await store.mlClearHealthMetricFields('2026-04-02', ['bloodPressureSystolic', 'bloodPressureDiastolic']))
    .toMatchObject({ date: '2026-04-02', bloodPressureSystolic: 118, bloodPressureDiastolic: 76 });
  expect(persisted.healthMetrics.find(row => row.date === '2026-04-02')).toEqual({ id: id1, date: '2026-04-02', heartRate: 60 });
  await store.mlClearHealthMetricFields('2026-04-03', ['bloodPressureSystolic', 'bloodPressureDiastolic']);
  expect(persisted.healthMetrics.find(row => row.date === '2026-04-03')).toBeUndefined();
  expect(await store.mlClearHealthMetricFields('2026-04-09', ['bloodPressureSystolic', 'bloodPressureDiastolic'])).toBeNull();
});

describe('external store test isolation', () => {
  it.each([undefined, join(tmpdir(), '..', 'MortalLoom.json')])(
    'refuses to read or write default and non-scratch files (%s)', async path => {
      settings = { mortalloom: { enabled: true, path } };
      expect(await store.isMortalLoomEnabled()).toBe(false);
      expect(await store.readStore()).toBeNull();
      await expect(store.mlUpsertHealthMetricByDate('2026-01-01', { steps: 10 })).rejects.toThrow('isolated temporary store');
      expect(readFileMock).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalled();
    });

  it('refuses a scratch-looking path whose directory links outside the temp root', async () => {
    const { mkdtemp, symlink, rm } = await vi.importActual('node:fs/promises');
    const scratch = await mkdtemp(join(tmpdir(), 'portos-mortal-loom-escape-'));
    try {
      const outside = join(scratch, 'outside');
      await symlink(homedir(), outside, 'junction');
      settings = { mortalloom: { enabled: true, path: join(outside, 'MortalLoom.json') } };
      await expect(store.mlUpsertHealthMetricByDate('2026-01-01', { steps: 10 })).rejects.toThrow('isolated temporary store');
      expect(readFileMock).not.toHaveBeenCalled();
      expect(writeFileMock).not.toHaveBeenCalled();
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});

import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  foldEidoverseName,
  inspectImportedOwnerCandidate,
  inspectUnboundImportedOwnerOnDisk,
  reclaimEidoverseWorldOwner,
  runManagedIdentityCli,
} from './eidoverseManagedIdentity.js';
import { __resetResidentOwnerGrantForTests, reconcileManagedResident } from './eidoverseResidentOwnerGrant.js';

const IMPORTED_OWNER_ID = 'u-aaaaaaaaaaaaaaaaaaaa';
const FRESH_SHADOW_ID = 'u-bbbbbbbbbbbbbbbbbbbb';
const RESIDENT_ID = 'u-cccccccccccccccccccc';
const APPROVAL = 'a'.repeat(64);

const V4_GENESIS = JSON.stringify({
  kind: 'genesis',
  actor: 'world',
  body: { dialect: 'eidoverse-log', v: 4 },
});

function roleSetLine(actor, targetId, role) {
  return JSON.stringify({
    kind: 'change',
    actor,
    op: 'set',
    body: { id: '@world', comp: `roles:${targetId}`, value: { role } },
  });
}

async function createDisposableFixture({ world = 'garden', directory, logLines, cliScript }) {
  const root = await mkdtemp(join(tmpdir(), 'portos-managed-identity-'));
  const worldsRoot = join(root, 'worlds');
  const worldDir = join(worldsRoot, world);
  const checkout = join(root, 'checkout');
  await Promise.all([
    mkdir(worldDir, { recursive: true }),
    mkdir(join(checkout, 'tools'), { recursive: true }),
  ]);
  await writeFile(join(worldsRoot, '.directory.json'), JSON.stringify({ v: 2, ids: directory }, null, 2));
  await writeFile(join(worldDir, 'world.jsonl'), `${[V4_GENESIS, ...logLines].join('\n')}\n`);
  if (cliScript) {
    await writeFile(join(checkout, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(checkout, 'tools', 'world.ts'), cliScript);
  }
  const fakeBun = join(root, 'fake-bun');
  await writeFile(fakeBun, `#!/bin/sh\nwhile [ "$1" = "--no-env-file" ] || [ "$1" = "--no-install" ]; do shift; done\nexec "${process.execPath}" "$@"\n`);
  await chmod(fakeBun, 0o755);
  return { root, worldsRoot, worldDir, checkout, bun: fakeBun };
}

// Node-executable CLI stub implementing the `tools/world.ts managed-identity`
// stdin/stdout receipt contract so we exercise the real `runManagedIdentityCli`
// spawn harness against disposable on-disk files.
const FIXTURE_MANAGED_IDENTITY_CLI = `
import fs from 'node:fs';
import path from 'node:path';

const [, , cmd, verb, world] = process.argv;
if (cmd !== 'managed-identity') process.exit(2);
const worldsDir = process.env.WORLDS_DIR;
const input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
const dirPath = path.join(worldsDir, '.directory.json');
const dir = JSON.parse(fs.readFileSync(dirPath, 'utf8'));
const worldDir = path.join(worldsDir, world);
const logLines = fs.readFileSync(path.join(worldDir, 'world.jsonl'), 'utf8').trim().split('\\n').map((l) => JSON.parse(l));

const owners = new Set();
const actors = new Set();
for (const entry of logLines.slice(1)) {
  if (entry.actor) actors.add(entry.actor);
  if (entry.kind === 'change' && entry.op === 'set' && entry.body?.id === '@world' && entry.body?.comp?.startsWith('roles:')) {
    const id = entry.body.comp.slice(6);
    actors.add(id);
    if (entry.body.value?.role === 'owner') owners.add(id);
    else owners.delete(id);
  }
}

const account = input.account || '';
const name = account.startsWith('local:') ? account.slice(6) : '';
const fold = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const worn = Object.entries(dir.ids).find(([, e]) => (e.subs || []).includes(account))?.[0] || null;
const imported = Object.entries(dir.ids).filter(([id, e]) => e.kind === 'imported' && !(e.subs || []).length && owners.has(id) && fold(e.name) === fold(name));

const emit = (receipt, code = 0) => {
  process.stdout.write('managed-identity-json ' + JSON.stringify({ v: 1, ...receipt }) + '\\n');
  process.exit(code);
};

if (imported.length !== 1) emit({ status: 'refused', world, reason: 'No unique unbound imported owner matches ' + name }, 1);
if (worn && actors.has(worn)) emit({ status: 'refused', world, reason: 'Current identity ' + worn + ' already wrote an entry in ' + world }, 1);

const [importedId, importedEntry] = imported[0];
const approval = '${APPROVAL}';

if (verb === 'review') {
  emit({ status: 'reviewed', world, imported: { id: importedId, name: importedEntry.name }, account, released: worn, approval }, 0);
}
if (verb === 'apply') {
  if (input.approved !== approval) emit({ status: 'refused', world, reason: 'Approval mismatch' }, 1);
  if (worn) delete dir.ids[worn];
  dir.ids[importedId].subs = [account];
  dir.ids[importedId].kind = 'account';
  fs.writeFileSync(dirPath, JSON.stringify(dir, null, 2));
  fs.appendFileSync(path.join(worldDir, 'world.mod.jsonl'), JSON.stringify({ verb: 'adopt', who: importedId, released: worn, operator: true }) + '\\n');
  emit({ status: 'applied', world, imported: { id: importedId, name: importedEntry.name }, released: worn }, 0);
}
process.exit(2);
`;

describe('Eidoverse managed identity inspection and reclaim', () => {
  const tempRoots = [];

  afterEach(async () => {
    __resetResidentOwnerGrantForTests();
    vi.restoreAllMocks();
    await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it('folds Eidoverse display names identically to the runtime directory', () => {
    expect(foldEidoverseName('Marígold')).toBe('marigold');
    expect(foldEidoverseName('Ada_Lovelace')).toBe('adalovelace');
    expect(foldEidoverseName('  Ada-Lovelace ')).toBe('adalovelace');
  });

  it('detects an unbound imported owner on disk when local:<name> wears no identity or a recordless identity', async () => {
    const clean = await createDisposableFixture({
      directory: {
        [IMPORTED_OWNER_ID]: { name: 'Ada', subs: [], kind: 'imported', since: 1 },
      },
      logLines: [roleSetLine('world', IMPORTED_OWNER_ID, 'owner')],
    });
    tempRoots.push(clean.root);

    expect(await inspectUnboundImportedOwnerOnDisk({
      worldsRoot: clean.worldsRoot, world: 'garden', humanName: 'ada',
    })).toEqual({
      status: 'unbound', importedName: 'Ada', willRelease: false, reclaimAvailable: false,
    });

    // Recordless shadow identity still surfaces with willRelease: true.
    await writeFile(join(clean.worldsRoot, '.directory.json'), JSON.stringify({
      v: 2,
      ids: {
        [IMPORTED_OWNER_ID]: { name: 'Ada', subs: [], kind: 'imported', since: 1 },
        [FRESH_SHADOW_ID]: { name: 'Ada', subs: ['local:Ada'], kind: 'account', since: 2 },
      },
    }));
    expect(await inspectUnboundImportedOwnerOnDisk({
      worldsRoot: clean.worldsRoot, world: 'garden', humanName: 'Ada',
    })).toEqual({
      status: 'unbound', importedName: 'Ada', willRelease: true, reclaimAvailable: false,
    });

    // Once the fresh identity wrote an entry, dry-facts fallback does not mark it cleanly unbound.
    await writeFile(join(clean.worldDir, 'world.jsonl'), `${[
      V4_GENESIS,
      roleSetLine('world', IMPORTED_OWNER_ID, 'owner'),
      JSON.stringify({ kind: 'change', actor: FRESH_SHADOW_ID, op: 'create', body: { id: 'e-1' } }),
    ].join('\n')}\n`);
    expect(await inspectUnboundImportedOwnerOnDisk({
      worldsRoot: clean.worldsRoot, world: 'garden', humanName: 'Ada',
    })).toBeNull();
  });

  it('disposable managed-runtime fixture: reconcile never mints local:<name>, and one reclaim leaves human and resident as owners', async () => {
    const fixture = await createDisposableFixture({
      directory: {
        [IMPORTED_OWNER_ID]: { name: 'Ada', subs: [], kind: 'imported', since: 1 },
      },
      logLines: [roleSetLine('world', IMPORTED_OWNER_ID, 'owner')],
      cliScript: FIXTURE_MANAGED_IDENTITY_CLI,
    });
    tempRoots.push(fixture.root);

    const target = { checkout: fixture.checkout, bun: fixture.bun, git: dirname(process.execPath) };
    const withTarget = async (_repoPath, run) => run(target);
    const app = { repoPath: fixture.checkout };

    // Simulate a live world whose human role is derived from the on-disk directory.
    const worldRoles = new Map([[`roles:${IMPORTED_OWNER_ID}`, { role: 'owner' }]]);
    const connect = vi.fn(({ id, spectate }) => ({
      waitForSnapshot: async () => {
        const dir = JSON.parse(await readFile(join(fixture.worldsRoot, '.directory.json'), 'utf8'));
        const entry = Object.entries(dir.ids).find(([, e]) => (e.subs || []).includes(`local:${id}`));
        const humanActor = entry ? entry[0] : FRESH_SHADOW_ID;
        const role = worldRoles.get(`roles:${humanActor}`)?.role ?? 'member';
        return { actor: humanActor, yourRights: { role } };
      },
      getReplica: () => ({ entities: new Map([['@world', { components: worldRoles }]]) }),
      hasPresentActor: () => false,
      request: vi.fn(async (verb, args) => {
        if (verb === 'set' && args.id === '@world') worldRoles.set(args.component, args.value);
        return { ok: true };
      }),
      close: vi.fn(async () => {}),
      spectate,
    }));

    const checkImportedOwner = (args) => inspectImportedOwnerCandidate(args, {
      findApp: async () => app,
      resolveWorldsRoot: async () => fixture.worldsRoot,
      withTarget,
      runCli: runManagedIdentityCli,
    });

    const reconcileDeps = {
      enroll: async () => ({ status: 'already' }),
      connect,
      readConfig: async () => ({ world: 'garden', human: { id: 'Ada', name: 'Ada', avatar: 'robot' } }),
      resident: async () => ({ id: 'res-1', token: 'resident-token' }),
      identify: async () => ({ actor: RESIDENT_ID }),
      sleep: async () => {},
      settleMs: 0,
      checkImportedOwner,
    };

    // 1. Before reclaim: reconcile detects the unbound imported owner and NEVER connects as the human.
    const before = await reconcileManagedResident({ deps: reconcileDeps });
    expect(before.grant).toEqual({
      status: 'skipped',
      reason: 'imported-owner-unbound',
      importedName: 'Ada',
      willRelease: false,
      reclaimAvailable: true,
    });
    expect(connect).not.toHaveBeenCalled();

    // Directory still has no minted local:Ada identity.
    const dirBefore = JSON.parse(await readFile(join(fixture.worldsRoot, '.directory.json'), 'utf8'));
    expect(Object.keys(dirBefore.ids)).toEqual([IMPORTED_OWNER_ID]);

    // 2. One-click reclaim: review -> fence -> stop -> apply -> release fence -> restart -> reconcile -> emit.
    const events = [];
    const fenceReleased = vi.fn(async () => { events.push('fence-released'); });
    const holdFence = vi.fn(async () => { events.push('fence-held'); return fenceReleased; });
    const stopWriter = vi.fn(async () => { events.push('writer-stopped'); return true; });
    const restartRuntime = vi.fn(async () => { events.push('runtime-restarted'); return { success: true }; });
    const waitReady = vi.fn(async () => { events.push('runtime-ready'); });
    const emitUpdated = vi.fn(() => { events.push('event-emitted'); });

    const reclaimed = await reclaimEidoverseWorldOwner({
      readConfig: async () => ({ world: 'garden', human: { name: 'Ada' } }),
      findApp: async () => app,
      resolveWorldsRoot: async () => fixture.worldsRoot,
      withTarget,
      runCli: runManagedIdentityCli,
      holdFence,
      stopWriter,
      restartRuntime,
      waitReady,
      reconcile: (options) => reconcileManagedResident({ ...options, deps: reconcileDeps }),
      emitUpdated,
      waitMs: 0,
    });

    expect(reclaimed).toEqual({
      status: 'reclaimed',
      world: 'garden',
      importedName: 'Ada',
      willRelease: false,
      grant: { status: 'granted' },
    });
    expect(events).toEqual([
      'fence-held',
      'writer-stopped',
      'fence-released',
      'runtime-restarted',
      'runtime-ready',
      'event-emitted',
    ]);
    // Both the human (bound to IMPORTED_OWNER_ID) and the resident now hold Owner.
    const dirAfter = JSON.parse(await readFile(join(fixture.worldsRoot, '.directory.json'), 'utf8'));
    expect(dirAfter.ids[IMPORTED_OWNER_ID].subs).toEqual(['local:Ada']);
    expect(worldRoles.get(`roles:${IMPORTED_OWNER_ID}`)).toEqual({ role: 'owner' });
    expect(worldRoles.get(`roles:${RESIDENT_ID}`)).toEqual({ role: 'owner' });
  });

  it('refuses verbatim and changes nothing when the human fresh identity already wrote an entry', async () => {
    const fixture = await createDisposableFixture({
      directory: {
        [IMPORTED_OWNER_ID]: { name: 'Ada', subs: [], kind: 'imported', since: 1 },
        [FRESH_SHADOW_ID]: { name: 'Ada', subs: ['local:Ada'], kind: 'account', since: 2 },
      },
      logLines: [
        roleSetLine('world', IMPORTED_OWNER_ID, 'owner'),
        JSON.stringify({ kind: 'change', actor: FRESH_SHADOW_ID, op: 'create', body: { id: 'e-1' } }),
      ],
      cliScript: FIXTURE_MANAGED_IDENTITY_CLI,
    });
    tempRoots.push(fixture.root);

    const beforeDir = await readFile(join(fixture.worldsRoot, '.directory.json'), 'utf8');
    const stopWriter = vi.fn();
    const holdFence = vi.fn();
    const emitUpdated = vi.fn();

    const target = { checkout: fixture.checkout, bun: fixture.bun, git: dirname(process.execPath) };
    const result = await reclaimEidoverseWorldOwner({
      readConfig: async () => ({ world: 'garden', human: { name: 'Ada' } }),
      findApp: async () => ({ repoPath: fixture.checkout }),
      resolveWorldsRoot: async () => fixture.worldsRoot,
      withTarget: async (_repoPath, run) => run(target),
      runCli: runManagedIdentityCli,
      holdFence,
      stopWriter,
      emitUpdated,
    });

    expect(result).toEqual({
      status: 'refused',
      reason: `Current identity ${FRESH_SHADOW_ID} already wrote an entry in garden`,
    });
    expect(holdFence).not.toHaveBeenCalled();
    expect(stopWriter).not.toHaveBeenCalled();
    expect(emitUpdated).not.toHaveBeenCalled();
    expect(await readFile(join(fixture.worldsRoot, '.directory.json'), 'utf8')).toBe(beforeDir);
  });

  it('returns unavailable with an update hint when the pinned runtime lacks the managed-identity verb', async () => {
    const result = await reclaimEidoverseWorldOwner({
      readConfig: async () => ({ world: 'garden', human: { name: 'Ada' } }),
      findApp: async () => ({ repoPath: '/tmp/example-worlds' }),
      resolveWorldsRoot: async () => '/tmp/example-worlds/worlds',
      withTarget: async () => ({ status: 'unavailable', reason: 'unsupported-contract' }),
    });

    expect(result).toEqual({
      status: 'unavailable',
      reason: 'Update Eidoverse Worlds to reclaim imported ownership automatically.',
    });
  });
});

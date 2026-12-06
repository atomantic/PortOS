import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertEidoverseWorldUpdateReady, inspectEidoverseWorldSaves } from './eidoverseWorldUpgradePreflight.js';

const v4 = JSON.stringify({ kind: 'genesis', body: { dialect: 'eidoverse-log', v: 4 } }) + '\n';

describe('Eidoverse managed update save preflight', () => {
  let repo;
  let worlds;
  let app;
  let world;
  let stateFile;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), 'portos-eidoverse-preflight-'));
    worlds = join(repo, 'custom world data');
    stateFile = join(repo, 'portos-world.json');
    world = join(worlds, 'first-garden');
    app = { repoPath: repo, startCommands: ['bun "--env-file=run settings.env" server/server.ts'] };
    await mkdir(world, { recursive: true });
    await writeFile(join(repo, 'run settings.env'), `WORLDS_DIR="${worlds}"\n`);
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('pauses on the original format in the configured custom directory without changing it', async () => {
    const source = '{"seq":0,"actor":"world","verb":"found"}\n';
    const file = join(world, 'log.jsonl');
    await writeFile(file, source);
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
      code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
      message: expect.stringContaining('first-garden (legacy log.jsonl)'),
    });
    expect(await readFile(file, 'utf8')).toBe(source);
  });

  it('finds one confirmed legacy candidate and exposes only typed, bounded diagnostics', async () => {
    await writeFile(join(world, 'log.jsonl'), 'untouched legacy data');
    await writeFile(stateFile, JSON.stringify({ world: ' First-Garden ' }));
    const inactiveWorld = join(worlds, 'inactive');
    await mkdir(inactiveWorld);
    await writeFile(join(inactiveWorld, 'world.jsonl'), 'not v4');

    await expect(inspectEidoverseWorldSaves(app, { stateFile, inheritedWorldDir: worlds })).resolves.toEqual({
      selectedWorld: 'first-garden',
      blocked: [{ world: 'first-garden', kind: 'legacy-world-log', selected: true }],
      inactive: [{ world: 'inactive', kind: 'unknown-world-log', selected: false }],
      rehearsal: { status: 'legacy-candidate', worldsRoot: await realpath(worlds), world: 'first-garden' },
    });
    const blocked = await assertEidoverseWorldUpdateReady(app, { stateFile }).catch(error => error);
    expect(blocked.context).toEqual({
      worldUpgrade: {
        selectedWorld: 'first-garden',
        rehearsalStatus: 'legacy-candidate',
        blocked: [{ world: 'first-garden', kind: 'legacy-world-log', selected: true }],
        blockedCount: 1,
      },
    });
    expect(JSON.stringify(blocked.context)).not.toContain(worlds);
    expect(await readdir(world)).toEqual(['log.jsonl']);
    expect(await readFile(join(world, 'log.jsonl'), 'utf8')).toBe('untouched legacy data');
  });

  it('does not guess a rehearsal source across configured and inherited world roots', async () => {
    await writeFile(join(world, 'log.jsonl'), 'legacy');
    await writeFile(stateFile, JSON.stringify({ world: 'first-garden' }));
    const inherited = join(repo, 'other worlds');
    await mkdir(inherited);
    await expect(inspectEidoverseWorldSaves(app, { stateFile, inheritedWorldDir: inherited })).resolves.toMatchObject({
      blocked: [{ world: 'first-garden', kind: 'legacy-world-log', selected: true }],
      rehearsal: { status: 'ambiguous-selection' },
    });
  });

  it('does not assume a sole legacy world with no saved selection is the active world', async () => {
    await writeFile(join(world, 'log.jsonl'), 'legacy');
    await expect(inspectEidoverseWorldSaves(app, { stateFile })).resolves.toMatchObject({
      selectedWorld: null,
      rehearsal: { status: 'ambiguous-selection' },
    });
  });

  it('does not offer a rehearsal candidate when no migration is needed', async () => {
    await writeFile(join(world, 'world.jsonl'), v4);
    await expect(inspectEidoverseWorldSaves(app, { stateFile })).resolves.toMatchObject({
      blocked: [],
      rehearsal: { status: 'not-needed' },
    });
  });

  it('never rehearses a half-converted world as legacy', async () => {
    await writeFile(join(world, 'log.jsonl'), 'legacy');
    await writeFile(join(world, 'translation.lock'), 'interrupted');
    await writeFile(stateFile, JSON.stringify({ world: 'first-garden' }));
    await expect(inspectEidoverseWorldSaves(app, { stateFile })).resolves.toMatchObject({
      blocked: [{ world: 'first-garden', kind: 'interrupted-conversion', selected: true }],
      rehearsal: { status: 'unsupported-save' },
    });
  });

  it.skipIf(process.platform === 'win32')('does not offer a rehearsal candidate through a configured root symlink', async () => {
    await writeFile(join(world, 'log.jsonl'), 'legacy');
    await writeFile(stateFile, JSON.stringify({ world: 'first-garden' }));
    const linkedRoot = join(repo, 'linked-worlds');
    await symlink(worlds, linkedRoot);
    await writeFile(join(repo, 'run settings.env'), `WORLDS_DIR="${linkedRoot}"\n`);
    await expect(inspectEidoverseWorldSaves(app, { stateFile })).resolves.toMatchObject({
      blocked: [{ world: 'first-garden', kind: 'legacy-world-log', selected: true }],
      rehearsal: { status: 'linked-root' },
    });
  });

  it('permits valid current saves, preserved originals and inactive archive directories', async () => {
    await writeFile(join(world, 'world.jsonl'), v4);
    await writeFile(join(world, 'log.original.jsonl'), 'kept');
    const archive = join(worlds, '.quarantine-legacy');
    await mkdir(archive);
    await writeFile(join(archive, 'log.jsonl'), 'archive');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).resolves.toEqual({ inactiveWarning: null });
  });

  it.each(['both-logs', 'backup-only', 'staged', 'pending-identities'])('blocks an interrupted %s swap even without a lock', async kind => {
    if (kind !== 'backup-only') await writeFile(join(world, 'world.jsonl'), v4);
    if (kind === 'staged') await mkdir(join(worlds, '.translating-first-garden-1234abcd'));
    else await writeFile(join(world, { 'both-logs': 'log.jsonl', 'backup-only': 'log.original.jsonl', 'pending-identities': '.identities.json' }[kind]), 'partial');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
      message: expect.stringContaining('interrupted conversion'),
    });
  });

  it('never mistakes an interrupted swap for a ready world', async () => {
    await writeFile(join(world, 'world.jsonl'), v4);
    await writeFile(join(world, 'translation.lock'), 'left by interrupted swap');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
      message: expect.stringContaining('interrupted conversion'),
    });
  });

  it.each(['not json\n', '{"kind":"genesis","body":{"dialect":"eidoverse-log","v":3}}\n'])(
    'pauses on a malformed or unsupported current log',
    async (contents) => {
      await writeFile(join(world, 'world.jsonl'), contents);
      await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
        message: expect.stringContaining('unrecognized world.jsonl'),
      });
    },
  );

  it('also inspects the inherited environment path', async () => {
    const inherited = join(repo, 'actual pm2 data');
    const inheritedWorld = join(inherited, 'garden-two');
    await mkdir(inheritedWorld, { recursive: true });
    await writeFile(join(inheritedWorld, 'log.jsonl'), 'legacy');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile, inheritedWorldDir: inherited })).rejects.toMatchObject({
      message: expect.stringContaining('garden-two (legacy log.jsonl)'),
    });
  });

  it.skipIf(process.platform === 'win32')('does not traverse linked world directories', async () => {
    await symlink(world, join(worlds, 'linked-garden'));
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
      message: expect.stringContaining('linked world directory'),
    });
  });

  it('warns on inactive saves and matches the same case normalization as the PortOS world picker', async () => {
    await writeFile(join(world, 'world.jsonl'), v4);
    await writeFile(stateFile, JSON.stringify({ world: ' First-Garden ' }));
    const inactive = join(worlds, 'old-bench');
    await mkdir(inactive);
    await writeFile(join(inactive, 'log.jsonl'), 'kept');

    await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).resolves.toMatchObject({
      inactiveWarning: expect.stringContaining('old-bench (legacy log.jsonl)'),
    });
    expect(await readFile(join(inactive, 'log.jsonl'), 'utf8')).toBe('kept');
  });

  it('still blocks on the selected legacy world or when the configured selection is stale', async () => {
    await writeFile(join(world, 'log.jsonl'), 'legacy');
    for (const selected of ['first-garden', 'gone']) {
      await writeFile(stateFile, JSON.stringify({ world: selected }));
      await expect(assertEidoverseWorldUpdateReady(app, { stateFile })).rejects.toMatchObject({
        code: 'EIDOVERSE_WORLD_UPGRADE_REQUIRED',
      });
    }
  });

  it('fails closed on a configured root that cannot be read as a directory', async () => {
    const file = join(repo, 'not-a-directory');
    await writeFile(file, '');
    await expect(assertEidoverseWorldUpdateReady(app, { stateFile, inheritedWorldDir: file })).rejects.toMatchObject({
      code: 'EIDOVERSE_WORLD_CHECK_FAILED',
    });
  });
});

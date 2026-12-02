import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  inspectSglangQwenProject,
  readRecordedSglangProjectDir,
  recordSglangProjectDir,
  resolveSglangProjectDir,
  sglangDefaultProjectDir,
  sglangProjectDirIsSettled,
  sglangStartBlockedReason,
  SGLANG_PROJECT_DIR_ENV,
  SGLANG_WEIGHTS_DIR_ENV,
} from './sglangQwenProject.js';

let root;
/**
 * A fully injected env — HOME/USERPROFILE included — so no assertion here can
 * ever be answered by the developer's real HuggingFace cache.
 */
const envAt = (overrides = {}) => ({ HOME: root, USERPROFILE: root, ...overrides });
/**
 * The `.env` PortOS records a detected directory in — inside the sandbox, so a
 * value the developer's own install recorded can never answer an assertion here
 * (nor can one of these writes land in it).
 */
const envPath = () => join(root, '.env');

const projectDir = () => join(root, 'sglang-qwen38');
const hubRoot = () => join(projectDir(), 'hf-cache', 'hub');
const modelName = 'Qwen3.8-27B-FP8';
const shard1 = 'model-00001-of-00002.safetensors';
const shard2 = 'model-00002-of-00002.safetensors';

function writeTensor(path, payloadBytes = 4) {
  const header = Buffer.from(JSON.stringify({ weight: { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }));
  const paddedHeader = Buffer.from(header.toString().padEnd(Math.ceil(header.length / 8) * 8));
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(paddedHeader.length));
  writeFileSync(path, Buffer.concat([length, paddedHeader, Buffer.alloc(payloadBytes)]));
}

function writeMetadata(dir) {
  mkdirSync(dir, { recursive: true });
  for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
    writeFileSync(join(dir, name), '{}');
  }
}

function writeSnapshot(repo, ref = 'a'.repeat(40)) {
  mkdirSync(join(repo, 'refs'), { recursive: true });
  writeFileSync(join(repo, 'refs', 'main'), ref + '\n');
  const snapshot = join(repo, 'snapshots', ref);
  writeMetadata(snapshot);
  writeFileSync(join(snapshot, 'model.safetensors.index.json'), JSON.stringify({
    weight_map: { left: shard1, right: shard2 },
  }));
  writeTensor(join(snapshot, shard1));
  writeTensor(join(snapshot, shard2));
  return snapshot;
}

async function expectStartBlocked(env = envAt()) {
  mkdirSync(projectDir(), { recursive: true });
  writeFileSync(join(projectDir(), 'compose.yaml'), '');
  const project = await inspectSglangQwenProject(env, envPath());
  expect(project).toMatchObject({ hasWeights: false, weightsRoot: null });
  expect(sglangStartBlockedReason(project)).toContain('no complete Qwen3.8-27B checkpoint');
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'sglang-project-')); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('resolveSglangProjectDir', () => {
  it('defaults to ~/sglang-qwen38', () => {
    expect(resolveSglangProjectDir(envAt(), envPath())).toBe(sglangDefaultProjectDir(envAt()));
    expect(resolveSglangProjectDir(envAt(), envPath())).toBe(join(root, 'sglang-qwen38'));
  });

  it('honors the override, ignoring a blank one', () => {
    expect(resolveSglangProjectDir(envAt({ [SGLANG_PROJECT_DIR_ENV]: '/srv/sglang' }), envPath())).toBe('/srv/sglang');
    expect(resolveSglangProjectDir(envAt({ [SGLANG_PROJECT_DIR_ENV]: '   ' }), envPath())).toBe(join(root, 'sglang-qwen38'));
  });

  it('falls back to the UNC path PortOS detected and recorded for itself', async () => {
    // The Windows shape: the project is prepared by hand inside a WSL2 distro,
    // and `~/sglang-qwen38` resolves to a Windows home it is not in.
    const recorded = '\\\\wsl.localhost\\Example-Distro\\home\\example-user\\sglang-qwen38';
    await recordSglangProjectDir(recorded, envPath());

    expect(readRecordedSglangProjectDir(envPath())).toBe(recorded);
    expect(resolveSglangProjectDir(envAt(), envPath())).toBe(recorded);
    // An exported override still outranks it — that is this run's decision, and
    // a directory detected on some earlier run must not outlive it.
    expect(resolveSglangProjectDir(envAt({ [SGLANG_PROJECT_DIR_ENV]: '/srv/sglang' }), envPath())).toBe('/srv/sglang');
  });

  it('rewrites its own record instead of appending a second line', async () => {
    writeFileSync(envPath(), 'PGPASSWORD=portos');
    await recordSglangProjectDir('/srv/first', envPath());
    await recordSglangProjectDir('/srv/second', envPath());

    const contents = readFileSync(envPath(), 'utf8');
    expect(contents.match(/^SGLANG_QWEN_PROJECT_DIR=/gm)).toHaveLength(1);
    expect(readRecordedSglangProjectDir(envPath())).toBe('/srv/second');
    // The line it was appended after had no trailing newline — splicing onto it
    // would have corrupted both settings.
    expect(contents).toContain('PGPASSWORD=portos\n');
  });

  it('reports nothing settled until something answers', async () => {
    expect(sglangProjectDirIsSettled(envAt(), envPath())).toBe(false);
    expect(sglangProjectDirIsSettled(envAt({ [SGLANG_PROJECT_DIR_ENV]: '/srv/sglang' }), envPath())).toBe(true);

    await recordSglangProjectDir('/srv/recorded', envPath());
    expect(sglangProjectDirIsSettled(envAt(), envPath())).toBe(true);
  });
});

describe('inspectSglangQwenProject', () => {
  it('reports an absent project without claiming anything about weights', async () => {
    const project = await inspectSglangQwenProject(envAt(), envPath());
    expect(project).toMatchObject({ hasProject: false, composeFile: null, weightsRoot: null });
    // No cache root was readable, so `hasWeights` must be the null sentinel —
    // NOT `false`, which would claim the caches were read and found empty.
    expect(project.hasWeights).toBeNull();
  });

  it('finds a compose file in docker\'s own precedence order', async () => {
    const dir = join(root, 'sglang-qwen38');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'compose.yaml'), '');
    expect((await inspectSglangQwenProject(envAt(), envPath())).composeFile).toBe('compose.yaml');
    writeFileSync(join(dir, 'docker-compose.yml'), '');
    expect((await inspectSglangQwenProject(envAt(), envPath())).composeFile).toBe('docker-compose.yml');
  });

  it('distinguishes a readable-but-empty cache from an unreadable one', async () => {
    const dir = join(root, 'sglang-qwen38');
    mkdirSync(join(dir, 'hf-cache'), { recursive: true });
    const project = await inspectSglangQwenProject(envAt(), envPath());
    expect(project.hasWeights).toBe(false);
    expect(project.weightsRoot).toBeNull();
  });

  it('detects a complete sharded HuggingFace snapshot at refs/main', async () => {
    const hub = hubRoot();
    writeSnapshot(join(hub, `models--Qwen--${modelName}`));
    const project = await inspectSglangQwenProject(envAt(), envPath());
    expect(project).toMatchObject({ hasWeights: true, weightsRoot: hub });
  });

  it('blocks Start when the target Hub repository directory is empty', async () => {
    mkdirSync(join(hubRoot(), `models--Qwen--${modelName}`), { recursive: true });
    await expectStartBlocked();
  });

  it('ignores a complete unrelated Qwen repository in the default Hub cache', async () => {
    writeSnapshot(join(root, '.cache', 'huggingface', 'hub', 'models--Qwen--Qwen-Image-2.1'));
    await expectStartBlocked();
  });

  it.each(['missing shard', 'truncated shard', 'stale snapshot', 'invalid ref'])(
    'blocks Start for a Hub cache with a %s',
    async (problem) => {
      const repo = join(hubRoot(), `models--Qwen--${modelName}`);
      const snapshot = writeSnapshot(repo);
      if (problem === 'missing shard') rmSync(join(snapshot, shard2));
      if (problem === 'truncated shard') writeTensor(join(snapshot, shard2), 3);
      if (problem === 'stale snapshot') writeFileSync(join(repo, 'refs', 'main'), 'b'.repeat(40));
      if (problem === 'invalid ref') writeFileSync(join(repo, 'refs', 'main'), `./${'a'.repeat(40)}`);
      await expectStartBlocked();
    },
  );

  it('detects a complete --local-dir single-file checkpoint', async () => {
    const models = join(projectDir(), 'models');
    const checkpoint = join(models, modelName);
    writeMetadata(checkpoint);
    writeTensor(join(checkpoint, 'model.safetensors'));
    expect(await inspectSglangQwenProject(envAt(), envPath())).toMatchObject({ hasWeights: true, weightsRoot: models });
  });

  it.each(['{}', '{"weight_map":{}}', '{"weight_map":{"weight":"../outside.safetensors"}}'])(
    'blocks Start for a local checkpoint with index %s',
    async (index) => {
      const models = join(projectDir(), 'models');
      const checkpoint = join(models, modelName);
      writeMetadata(checkpoint);
      writeTensor(join(checkpoint, 'model.safetensors'));
      writeTensor(join(models, 'outside.safetensors'));
      writeFileSync(join(checkpoint, 'model.safetensors.index.json'), index);
      await expectStartBlocked();
    },
  );

  it('blocks Start when a local single-file checkpoint lacks metadata or has truncated weights', async () => {
    const checkpoint = join(projectDir(), 'models', modelName);
    writeMetadata(checkpoint);
    writeTensor(join(checkpoint, 'model.safetensors'), 3);
    await expectStartBlocked();

    writeTensor(join(checkpoint, 'model.safetensors'));
    writeFileSync(join(checkpoint, 'tokenizer.json'), '');
    await expectStartBlocked();
  });

  it('checks the explicit weights override first', async () => {
    const elsewhere = join(root, 'elsewhere');
    writeSnapshot(join(hubRoot(), `models--Qwen--${modelName}`));
    writeSnapshot(join(elsewhere, 'models--Qwen--Qwen3.8-27B-NVFP4'));
    const project = await inspectSglangQwenProject(envAt({ [SGLANG_WEIGHTS_DIR_ENV]: elsewhere }), envPath());
    expect(project).toMatchObject({ hasWeights: true, weightsRoot: elsewhere });
  });
});

describe('sglangStartBlockedReason', () => {
  const base = { dir: '/srv/sglang', hasProject: true, composeFile: 'docker-compose.yml', hasWeights: true };

  it('allows a fully prepared project', () => {
    expect(sglangStartBlockedReason(base)).toBeNull();
  });

  it('names the project dir and the doc when the directory is missing', () => {
    const reason = sglangStartBlockedReason({ ...base, hasProject: false });
    expect(reason).toContain('/srv/sglang');
    expect(reason).toContain('docs/features/local-llm-runtimes.md#sglang-on-hopper-or-blackwell');
  });

  it('points at the doc\'s compose file when only that is missing', () => {
    expect(sglangStartBlockedReason({ ...base, composeFile: null }))
      .toContain('docs/features/local-llm-runtimes.md#sglang-on-hopper-or-blackwell');
  });

  it('gives the empty-cache and unreadable-cache cases DIFFERENT copy', () => {
    // The whole point of the tri-state: "your cache is empty" and "I cannot see
    // your cache" send the operator to different fixes.
    const empty = sglangStartBlockedReason({ ...base, hasWeights: false });
    const unknown = sglangStartBlockedReason({ ...base, hasWeights: null });
    expect(empty).toContain('no complete Qwen3.8-27B checkpoint');
    expect(unknown).toMatch(/cannot read a HuggingFace cache/);
    expect(unknown).toContain('docker compose up -d --no-build --pull never');
    // Both overrides, because a stale recorded project directory is now one of
    // the ways this case is reached on Windows.
    expect(unknown).toContain(SGLANG_WEIGHTS_DIR_ENV);
    expect(unknown).toContain(SGLANG_PROJECT_DIR_ENV);
    expect(empty).not.toBe(unknown);
  });
});

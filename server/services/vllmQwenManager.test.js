import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinPlatform } from '../lib/testHelper.js';

const streaming = vi.hoisted(() => ({ runStreamingCommand: vi.fn(async () => ({ success: true })) }));
vi.mock('../lib/streamingSpawn.js', () => streaming);

// The compose project on disk. Mocked so the suite never stats a real checkout.
// PARTIAL for the rest of the module: `vllmProjectSetupState` is a pure
// classifier, and stubbing it would let a wrong reading of a real inspection
// pass here.
const project = vi.hoisted(() => ({
  inspectVllmQwenProject: vi.fn(),
  vllmStartBlockedReason: vi.fn(() => null),
  // PortOS's own `.env`, which the real pair reads and writes — mocked so a
  // suite can never be answered by (or write into) the developer's install.
  vllmProjectDirIsSettled: vi.fn(() => false),
  recordVllmProjectDir: vi.fn(async () => {}),
}));
vi.mock('../lib/vllmQwenProject.js', async (importOriginal) => ({ ...(await importOriginal()), ...project }));

// `wsl.exe`. Mocked because the real one answers on the developer's Windows box
// — the placement tests would then assert against THAT machine's distro.
const wsl = vi.hoisted(() => ({ detectWslProjectDir: vi.fn() }));
vi.mock('../lib/wslDistro.js', async (importOriginal) => ({ ...(await importOriginal()), ...wsl }));

import { readVllmQwenSetupState, startVllmQwenProject } from './vllmQwenManager.js';

const DIR = '/home/example/qwen-serving';
/** What `wsl.exe` says on a Windows host with an ordinary distro. */
const WSL_DIR = '\\\\wsl.localhost\\Ubuntu\\home\\example\\qwen-serving';
const emptyProject = { dir: DIR, hasProject: false, composeFile: null, hasWeights: null, weightsRoot: null };
const clonedProject = { ...emptyProject, hasProject: true, composeFile: 'docker-compose.yml', hasWeights: false };
const preparedProject = { ...clonedProject, hasWeights: true, weightsRoot: `${DIR}/models` };

/** The docker argv lists, in the order they were run. */
const dockerCalls = () => streaming.runStreamingCommand.mock.calls
  .filter(([cmd]) => cmd === 'docker')
  .map(([, args]) => args.join(' '));

let restorePlatform = () => {};

/** Swap the pinned platform mid-test, releasing the one `beforeEach` set. */
function repin(platform) {
  restorePlatform();
  restorePlatform = pinPlatform(platform);
}

beforeEach(() => {
  restorePlatform = pinPlatform('linux');
  project.inspectVllmQwenProject.mockReset().mockResolvedValue(preparedProject);
  project.vllmStartBlockedReason.mockReturnValue(null);
  project.vllmProjectDirIsSettled.mockImplementation(() => Boolean(process.env.VLLM_QWEN_PROJECT_DIR));
  wsl.detectWslProjectDir.mockResolvedValue({ dir: WSL_DIR, distro: 'Ubuntu', home: '\\\\wsl.localhost\\Ubuntu\\home\\example' });
  streaming.runStreamingCommand.mockResolvedValue({ success: true });
});

afterEach(() => {
  restorePlatform();
  vi.clearAllMocks();
  delete process.env.VLLM_QWEN_PROJECT_DIR;
});

describe('readVllmQwenSetupState', () => {
  it('reports empty when nothing is cloned, and when a checkout was never prepared', async () => {
    project.inspectVllmQwenProject.mockResolvedValue(emptyProject);
    expect(await readVllmQwenSetupState()).toBe('empty');

    project.inspectVllmQwenProject.mockResolvedValue(clonedProject);
    expect(await readVllmQwenSetupState()).toBe('empty');
  });

  it('never reports a cache it could not READ as empty', async () => {
    // The normal Windows shape before VLLM_QWEN_PROJECT_DIR points at the UNC
    // path. Calling this `empty` would offer to re-download ~20 GB that is
    // already on disk.
    project.inspectVllmQwenProject.mockResolvedValue({ ...clonedProject, hasWeights: null });
    expect(await readVllmQwenSetupState()).toBe('unknown');
  });

  it('reports ready for a prepared project', async () => {
    expect(await readVllmQwenSetupState()).toBe('ready');
  });
});

describe('startVllmQwenProject', () => {
  it('brings up an already-prepared compose project in its own directory', async () => {
    const result = await startVllmQwenProject({ emit: () => {}, isCancelled: () => false });

    expect(result.success).toBe(true);
    expect(streaming.runStreamingCommand).toHaveBeenCalledWith(
      'docker',
      ['compose', '--profile', 'single', 'up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'single'],
      expect.any(Function),
      expect.objectContaining({ cwd: DIR }),
    );
  });

  // Regression for #4821: the compose file maps "${PORT:-18020}:${PORT:-18020}"
  // and resolves that against docker's OWN caller environment, not the
  // project's .env — an unset `env` here lets PortOS's own PORT (its API
  // server's port, 5555 by default) leak into the child process and collide,
  // remapping the container onto the wrong port. Confirmed on a real RTX 3090
  // run: the resulting bind was literally invalid rather than just wrong.
  it('pins PORT to the vLLM loopback port so PortOS\'s own PORT cannot leak into compose', async () => {
    await startVllmQwenProject({ emit: () => {}, isCancelled: () => false });

    expect(streaming.runStreamingCommand).toHaveBeenCalledWith(
      'docker',
      ['compose', '--profile', 'single', 'up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'single'],
      expect.any(Function),
      expect.objectContaining({ env: { PORT: '18020' } }),
    );
  });

  it('derives PORT from a non-default endpoint rather than assuming 18020', async () => {
    await startVllmQwenProject({ emit: () => {}, endpoint: 'http://127.0.0.1:19999/v1', isCancelled: () => false });

    expect(streaming.runStreamingCommand).toHaveBeenCalledWith(
      'docker',
      ['compose', '--profile', 'single', 'up', '-d', '--no-deps', '--no-build', '--pull', 'never', 'single'],
      expect.any(Function),
      expect.objectContaining({ env: { PORT: '19999' } }),
    );
  });

  it.each([
    ['missing shard', 'empty', /missing or incomplete/],
    ['interrupted prepare', 'empty', /missing or incomplete/],
    ['drafter only', 'empty', /missing or incomplete/],
    ['unreadable cache', 'unknown', /VLLM_QWEN_WEIGHTS_DIR/],
    ['prepared operator checkout', 'ready', null],
  ])('checks %s through both setup and Start', async (layout, setup, reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'vllm-start-'));
    try {
      const actual = await vi.importActual('../lib/vllmQwenProject.js');
      process.env.VLLM_QWEN_PROJECT_DIR = dir;
      project.inspectVllmQwenProject.mockImplementation(() => actual.inspectVllmQwenProject({
        HOME: dir,
        VLLM_QWEN_PROJECT_DIR: dir,
      }));
      project.vllmStartBlockedReason.mockImplementation(actual.vllmStartBlockedReason);
      writeFileSync(join(dir, 'compose.yaml'), 'services: {}\n');
      const models = join(dir, 'models');
      const model = join(models, layout === 'drafter only'
        ? 'Qwen3.8-27B-DFlash2-W4A16' : 'Qwen3.8-27B-W4A16-AutoRound');
      if (layout === 'unreadable cache') {
        // A file in place of the configured directory fails readdir even as root.
        writeFileSync(models, 'not a directory');
      } else {
        mkdirSync(model, { recursive: true });
        for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json']) {
          writeFileSync(join(model, name), '{}');
        }
        const shard = 'model.safetensors';
        const header = Buffer.from(JSON.stringify({ weight: { dtype: 'U8', shape: [1], data_offsets: [0, 1] } }));
        const length = Buffer.alloc(8);
        length.writeBigUInt64LE(BigInt(header.length));
        if (layout !== 'missing shard') {
          writeFileSync(join(model, shard), Buffer.concat([length, header, Buffer.of(1)]));
        }
        if (layout !== 'drafter only') {
          const tensors = ['lm_head.weight_packed', 'model.embed_tokens.weight_packed',
            'mtp.layers.0.mlp.down_proj.weight_packed', 'mtp.draft_lm_head.weight_packed'];
          const weightMap = Object.fromEntries(tensors.map((name) => [name, shard]));
          writeFileSync(join(model, 'model.safetensors.index.json'), JSON.stringify({ weight_map: weightMap }));
          if (layout !== 'interrupted prepare') writeFileSync(join(model, 'mtp_draft_vocab_ids.pt'), 'vocab');
        }
      }

      expect(await readVllmQwenSetupState()).toBe(setup);
      const result = await startVllmQwenProject({ emit: () => {}, isCancelled: () => false });
      if (reason) {
        expect(result).toMatchObject({ success: false, error: expect.stringMatching(reason) });
        expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
      } else {
        expect(result.success).toBe(true);
        expect(dockerCalls()).toEqual(['compose --profile single up -d --no-deps --no-build --pull never single']);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('settles a Windows host\'s project directory before looking for the project', async () => {
    // A checkout prepared inside WSL — by hand, or by another install — sits at
    // a UNC path this PortOS has never been told about. Without this the start
    // looks on C:, finds nothing, and reports "cannot read a models directory".
    repin('win32');

    const result = await startVllmQwenProject({ emit: () => {}, isCancelled: () => false });

    expect(result.success).toBe(true);
    expect(project.recordVllmProjectDir).toHaveBeenCalledWith(WSL_DIR);
  });

  it('refuses without running compose when Windows has no WSL to place it in', async () => {
    repin('win32');
    wsl.detectWslProjectDir.mockResolvedValue({ dir: null, reason: 'no-wsl', error: 'ENOENT' });

    const result = await startVllmQwenProject({ emit: () => {}, isCancelled: () => false });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/wsl --install/) });
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
  });

  it('does not start a container nobody is waiting for', async () => {
    const result = await startVllmQwenProject({ emit: () => {}, isCancelled: () => true });

    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/Cancelled/) });
    expect(streaming.runStreamingCommand).not.toHaveBeenCalled();
  });
});

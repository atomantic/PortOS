import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { execFile } from '../../lib/childProcess.js';
import { convertMetaHumanFbxToGlb } from './metahumanFbxConverter.js';

function runPythonWorker(python, script, jobFile, extraEnv = {}) {
  return new Promise((resolve) => {
    execFile(python, [script, '--job', jobFile], { env: { ...process.env, ...extraEnv } }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        tail: `${stdout || ''}${stderr || ''}`,
      });
    });
  });
}

describe('convertMetaHumanFbxToGlb', () => {
  it('returns 503 when the Blender rigging runtime is not installed', async () => {
    await expect(
      convertMetaHumanFbxToGlb('/tmp/character.fbx', { resolvePython: () => null }),
    ).rejects.toMatchObject({ status: 503, code: 'BLENDER_RUNTIME_UNAVAILABLE' });
  });

  it('invokes the Blender worker with isolation flags and reads the converted GLB bytes', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'portos-mh-conv-test-'));
    try {
      const fakeGlb = Uint8Array.from([0x67, 0x6c, 0x54, 0x46]);
      const runWorker = vi.fn(async ({ jobFile }) => {
        const job = JSON.parse(await readFile(jobFile, 'utf8'));
        expect(job.inputFbx).toBe('/tmp/test.fbx');
        expect(job.allowExternalTextures).toBe(false);
        await writeFile(job.outputGlb, fakeGlb);
        return { code: 0, tail: '' };
      });
      const bytes = await convertMetaHumanFbxToGlb('/tmp/test.fbx', {
        resolvePython: () => '/opt/blender/python',
        runWorker,
        tempRoot,
      });
      expect(runWorker).toHaveBeenCalledTimes(1);
      expect([...bytes]).toEqual([...fakeGlb]);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('blocks external texture references for untrusted uploads while preserving authorized local imports', async () => {
    const sandbox = await mkdtemp(join(tmpdir(), 'portos-mh-worker-iso-'));
    try {
      // Outside secret PNG next to the upload folder (reproduces traversal from ../outside-secret.png)
      const secretPng = join(sandbox, 'outside-secret.png');
      await writeFile(secretPng, Buffer.from('SECRET_PNG_BYTES'));

      const uploadDir = join(sandbox, 'upload');
      await mkdir(uploadDir, { recursive: true });
      const fbxPath = join(uploadDir, 'cube.fbx');
      await writeFile(fbxPath, Buffer.from('synthetic-fbx'));

      // Synthetic mock bpy + bpy_extras package that simulates Blender's io_scene_fbx loading ../outside-secret.png
      const pyLib = join(sandbox, 'pylib');
      await mkdir(join(pyLib, 'bpy_extras'), { recursive: true });
      await writeFile(join(pyLib, 'bpy_extras', '__init__.py'), '');
      await writeFile(
        join(pyLib, 'bpy_extras', 'image_utils.py'),
        `import os
def load_image(imagepath, dirname="", *args, **kwargs):
    p = imagepath if os.path.isabs(imagepath) else os.path.join(dirname, imagepath)
    with open(p, "rb") as f:
        return f.read()
`,
      );
      await writeFile(
        join(pyLib, 'bpy.py'),
        `import os
import bpy_extras.image_utils as image_utils

class _Data:
    images = []

class _WmOps:
    def read_factory_settings(self, use_empty=True):
        pass

class _ImportSceneOps:
    def fbx(self, filepath="", use_anim=False, automatic_bone_orientation=True, use_image_search=False):
        # Simulate Blender io_scene_fbx resolving a relative texture path outside uploadDir
        image_utils.load_image("../outside-secret.png", dirname=os.path.dirname(filepath))

class _FileOps:
    packed = False
    def pack_all(self):
        self.packed = True

class _ExportSceneOps:
    def gltf(self, filepath="", **kwargs):
        if kwargs.get("export_try_sparse_sk", True) or kwargs.get("export_try_omit_sparse_sk"):
            raise AssertionError("Voice Call requires dense shape key accessors")
        with open(filepath, "wb") as f:
            f.write(b"glTF")

class _Ops:
    wm = _WmOps()
    import_scene = _ImportSceneOps()
    file = _FileOps()
    export_scene = _ExportSceneOps()

class _Path:
    @staticmethod
    def abspath(p):
        return os.path.abspath(p)

data = _Data()
ops = _Ops()
path = _Path()
`,
      );

      // 1. Untrusted browser upload (allowExternalTextures: false) MUST reject the outside texture reference!
      await expect(
        convertMetaHumanFbxToGlb(fbxPath, {
          allowExternalTextures: false,
          allowedRoot: uploadDir,
          resolvePython: () => 'python3',
          runWorker: ({ python, script, jobFile }) => runPythonWorker(python, script, jobFile, { PYTHONPATH: pyLib }),
          tempRoot: sandbox,
        }),
      ).rejects.toMatchObject({ status: 422, code: 'FBX_CONVERSION_FAILED' });

      // 2. Authorized host-control local import (allowExternalTextures: true) preserves sibling texture loading
      const okBytes = await convertMetaHumanFbxToGlb(fbxPath, {
        allowExternalTextures: true,
        resolvePython: () => 'python3',
        runWorker: ({ python, script, jobFile }) => runPythonWorker(python, script, jobFile, { PYTHONPATH: pyLib }),
        tempRoot: sandbox,
      });
      expect(Buffer.from(okBytes).toString('utf8')).toBe('glTF');
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  it('forwards AbortSignal to the Blender worker and rejects with AbortError on cancel', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'portos-mh-conv-cancel-'));
    const abortController = new AbortController();
    let capturedSignal = null;
    try {
      const runWorker = vi.fn(async ({ signal }) => {
        capturedSignal = signal;
        abortController.abort();
        return { code: -1, tail: 'Rigging worker was cancelled and terminated.' };
      });
      await expect(
        convertMetaHumanFbxToGlb('/tmp/test.fbx', {
          resolvePython: () => '/opt/blender/python',
          runWorker,
          tempRoot,
          signal: abortController.signal,
        }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(capturedSignal).toBe(abortController.signal);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});

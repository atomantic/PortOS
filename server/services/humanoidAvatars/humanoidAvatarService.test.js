import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METAHUMAN_LICENSE_NOTICE } from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { serializeGlb } from '../../lib/humanoidAvatars/glbContainer.js';
import { inspectVoiceRigGlb } from '../../lib/voice/riggedAvatar.js';
import {
  attachHumanoidAvatarToCast,
  createHumanoidAvatar,
  deleteHumanoidAvatar,
  getHumanoidAvatar,
  getHumanoidAvatarGlbPath,
  importMetaHumanAvatar,
  listHumanoidAvatars,
  updateHumanoidAvatar,
} from './humanoidAvatarService.js';

function buildSyntheticMetaHumanGlb({
  bones = [
    'DHIbody:pelvis', 'spine_01', 'spine_03', 'neck_01', 'head',
    'upperarm_l', 'lowerarm_l', 'hand_l', 'upperarm_r', 'lowerarm_r', 'hand_r',
    'thigh_l', 'calf_l', 'foot_l', 'thigh_r', 'calf_r', 'foot_r',
  ],
  morphNames = [
    'jawOpen', 'mouthPressLeft', 'mouthPressRight', 'mouthPucker',
    'mouthStretchLeft', 'mouthStretchRight', 'mouthFunnel',
    'mouthSmileLeft', 'mouthSmileRight', 'mouthRollLower',
    'tongueOut', 'eyeBlinkLeft', 'eyeBlinkRight',
  ],
  includeUri = false,
} = {}) {
  // Single synthetic triangle (3 vertices * 3 floats = 36 bytes) + 1 delta buffer per morph (36 bytes each)
  const positions = new Float32Array([
    0, 1.5, 0,
    0.1, 1.7, 0,
    -0.1, 1.7, 0,
  ]);
  const deltaBytes = new Float32Array([
    0, -0.02, 0,
    0, 0, 0,
    0, 0, 0,
  ]);
  const chunks = [new Uint8Array(positions.buffer)];
  const bufferViews = [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }];
  const accessors = [{
    bufferView: 0,
    componentType: 5126,
    count: 3,
    type: 'VEC3',
    min: [-0.1, 1.5, 0],
    max: [0.1, 1.7, 0],
  }];
  let offset = positions.byteLength;
  const targets = [];
  for (let i = 0; i < morphNames.length; i += 1) {
    chunks.push(new Uint8Array(deltaBytes.buffer));
    const bvIdx = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: deltaBytes.byteLength });
    offset += deltaBytes.byteLength;
    const accIdx = accessors.length;
    accessors.push({
      bufferView: bvIdx,
      componentType: 5126,
      count: 3,
      type: 'VEC3',
      min: [0, -0.02, 0],
      max: [0, 0, 0],
    });
    targets.push({ POSITION: accIdx });
  }

  const bin = new Uint8Array(offset);
  let cursor = 0;
  for (const c of chunks) { bin.set(c, cursor); cursor += c.byteLength; }

  const nodes = bones.map((name) => ({ name }));
  const meshNodeIdx = nodes.length;
  nodes.push({ name: 'FaceMesh', mesh: 0, ...(bones.length ? { skin: 0 } : {}) });

  const doc = {
    asset: { version: '2.0', generator: 'synthetic-test' },
    scenes: [{ nodes: [meshNodeIdx] }],
    scene: 0,
    nodes,
    ...(bones.length ? { skins: [{ joints: bones.map((_, i) => i) }] } : {}),
    meshes: [{
      name: 'FaceMesh',
      primitives: [{
        attributes: { POSITION: 0 },
        ...(targets.length ? { targets } : {}),
      }],
      ...(morphNames.length ? {
        weights: morphNames.map(() => 0),
        extras: { targetNames: [...morphNames] },
      } : {}),
    }],
    bufferViews,
    accessors,
    buffers: [{ byteLength: bin.byteLength, ...(includeUri ? { uri: 'https://example.invalid/evil.bin' } : {}) }],
  };

  return serializeGlb(doc, bin);
}

describe('humanoidAvatarService', () => {
  let dataDir;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'portos-humanoid-avatars-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('creates, instructs, attaches to Cast, lists, and deletes a rigged humanoid avatar', async () => {
    const attachMediaFn = vi.fn(async ({ ingredientId, filename, mimeType }) => ({
      ingredientId,
      filename,
      mimeType,
      mediaKey: 'cast-model-123.glb',
    }));

    const created = await createHumanoidAvatar(
      {
        instructions: 'tall woman in her 40s with short silver hair, leather jacket, stylized look',
        castIngredientId: 'cast-elena',
        attachToCast: true,
      },
      { dataDir, attachMediaFn },
    );

    expect(created.avatar.id).toMatch(/^avatar-/);
    expect(created.avatar.spec.style).toBe('stylized');
    expect(created.avatar.spec.hair.color).toBe('#cfd4dc');
    expect(created.avatar.spec.outfit.top).toBe('leather_jacket');
    expect(created.avatar.castMediaKey).toBe('cast-model-123.glb');
    expect(attachMediaFn).toHaveBeenCalledTimes(1);

    const glbPath = await getHumanoidAvatarGlbPath(created.avatar.id, { dataDir });
    const bytes = await readFile(glbPath);
    expect(inspectVoiceRigGlb(bytes).morphCount).toBe(19);

    const updated = await updateHumanoidAvatar(
      created.avatar.id,
      { instructions: 'change to red hoodie and realistic style' },
      { dataDir, mhrAssetsDir: dataDir, allowDownload: false },
    );
    expect(updated.avatar.spec.style).toBe('realistic');
    expect(updated.avatar.spec.outfit.top).toBe('hoodie');
    expect(updated.avatar.spec.outfit.topColor).toBe('#9e2626');
    expect(updated.avatar.history).toHaveLength(2);
    expect(updated.avatar.castMediaKey).toBeNull();

    const listed = await listHumanoidAvatars({ castIngredientId: 'cast-elena', dataDir });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.avatar.id);
    expect(listed[0].castMediaKey).toBeNull();

    const attached = await attachHumanoidAvatarToCast(created.avatar.id, { dataDir, attachMediaFn });
    expect(attached.media.mediaKey).toBe('cast-model-123.glb');
    expect(attachMediaFn).toHaveBeenCalledTimes(2);

    await deleteHumanoidAvatar(created.avatar.id, { dataDir });
    await expect(getHumanoidAvatar(created.avatar.id, { dataDir })).rejects.toMatchObject({ status: 404 });
  });

  it('imports a MetaHuman GLB upload, preserves GLB on metadata updates, and supports Cast attach', async () => {
    const synthGlb = buildSyntheticMetaHumanGlb();
    const attachMediaFn = vi.fn(async ({ ingredientId }) => ({
      ingredientId,
      mediaKey: 'cast-mh-001.glb',
    }));

    const imported = await importMetaHumanAvatar(
      {
        name: 'Nova Hero',
        filename: 'nova_hero.glb',
        dataBase64: Buffer.from(synthGlb).toString('base64'),
        castIngredientId: 'cast-nova',
        attachToCast: true,
      },
      { dataDir, attachMediaFn },
    );

    expect(imported.avatar.build.backend).toBe('metahuman');
    expect(imported.avatar.build.licenseNotice).toBe(METAHUMAN_LICENSE_NOTICE);
    expect(imported.avatar.build.skeleton).toBe('metahuman');
    expect(imported.avatar.build.voiceLipSyncReady).toBe(true);
    expect(imported.avatar.castMediaKey).toBe('cast-mh-001.glb');
    expect(attachMediaFn).toHaveBeenCalledTimes(1);

    const glbPath = await getHumanoidAvatarGlbPath(imported.avatar.id, { dataDir });
    const storedBytes = await readFile(glbPath);
    expect(inspectVoiceRigGlb(storedBytes).morphCount).toBe(13 + 19);

    // Saving the defaults on an older record leaves its Cast copy current.
    const defaults = await updateHumanoidAvatar(imported.avatar.id, { spec: { portraitLook: { studio: true } } }, { dataDir });
    expect(defaults.avatar.castMediaKey).toBe('cast-mh-001.glb');
    const portraitLook = {
      studio: false, brows: 1, iris: 'original', finish: 0, light: 0.75,
      fit: { neckWidth: -.35, hairLength: .2, weave: .75 },
    };
    const edited = await updateHumanoidAvatar(imported.avatar.id, { spec: { portraitLook } }, { dataDir });
    expect(edited.avatar.modelUrl).toBe(imported.avatar.modelUrl);
    expect(edited.avatar.build).toEqual(imported.avatar.build);
    expect(edited.avatar.castMediaKey).toBeNull();
    expect(attachMediaFn.mock.calls[0][0].library.humanoidAvatar).not.toHaveProperty('portraitLook');
    attachMediaFn.mockResolvedValueOnce({ mediaKey: 'cast-mh-002.glb' });
    await attachHumanoidAvatarToCast(imported.avatar.id, { dataDir, attachMediaFn });
    expect(attachMediaFn.mock.calls[1][0].library.humanoidAvatar).toMatchObject({
      portraitLook, portraitCamera: imported.avatar.build.portraitCamera,
    });

    // Metadata update preserves the imported MetaHuman GLB
    const renamed = await updateHumanoidAvatar(
      imported.avatar.id,
      { spec: { name: 'Nova Hero v2' } },
      { dataDir },
    );
    expect(renamed.avatar.spec.name).toBe('Nova Hero v2');
    expect(renamed.avatar.spec.portraitLook).toEqual(portraitLook);
    expect(renamed.avatar.build.backend).toBe('metahuman');
    expect(renamed.avatar.castMediaKey).toBe('cast-mh-002.glb');
    expect(await readFile(glbPath)).toEqual(storedBytes);

    const relinked = await updateHumanoidAvatar(imported.avatar.id, { spec: { castIngredientId: 'cast-alternate' } }, { dataDir });
    expect(relinked.avatar.castMediaKey).toBeNull();
    expect(relinked.avatar.modelUrl).toBe(renamed.avatar.modelUrl);
    expect(attachMediaFn).toHaveBeenCalledTimes(2);
    await attachHumanoidAvatarToCast(imported.avatar.id, { dataDir, attachMediaFn });
    expect((await getHumanoidAvatar(imported.avatar.id, { dataDir })).spec.portraitLook).toEqual(portraitLook);

    // Procedural reshape instructions are rejected for MetaHumans
    await expect(
      updateHumanoidAvatar(imported.avatar.id, { instructions: 'make taller with red hoodie' }, { dataDir }),
    ).rejects.toMatchObject({ status: 400, code: 'METAHUMAN_READ_ONLY_GEOMETRY' });
    await expect(updateHumanoidAvatar(imported.avatar.id, { rebuild: true }, { dataDir }))
      .rejects.toMatchObject({ status: 400, code: 'AVATAR_REBUILD_UNSUPPORTED' });
    expect(await readFile(glbPath)).toEqual(storedBytes);
  });

  it('imports a MetaHuman FBX via the Blender converter and gates sourcePath behind host control', async () => {
    const synthGlb = buildSyntheticMetaHumanGlb();
    const fbxPath = join(dataDir, 'exported_mh.fbx');
    await writeFile(fbxPath, Buffer.from('synthetic-fbx-header'));

    await expect(
      importMetaHumanAvatar({ sourcePath: fbxPath, allowLocalPath: false }, { dataDir }),
    ).rejects.toMatchObject({ status: 403, code: 'HOST_CONTROL_REQUIRED' });

    const convertFbxFn = vi.fn(async () => synthGlb);
    const imported = await importMetaHumanAvatar(
      { sourcePath: fbxPath, allowLocalPath: true },
      { dataDir, convertFbxFn },
    );
    expect(convertFbxFn).toHaveBeenCalledWith(fbxPath, { allowExternalTextures: true });
    expect(imported.avatar.build.backend).toBe('metahuman');
    expect(imported.importReport.sourceFormat).toBe('fbx');
    expect(imported.avatar.spec.name).toBe('exported mh');

    // Browser FBX upload passes allowExternalTextures: false so host images cannot be read
    convertFbxFn.mockClear();
    const uploadedFbx = await importMetaHumanAvatar(
      {
        filename: 'browser_upload.fbx',
        dataBase64: Buffer.from('synthetic-fbx').toString('base64'),
      },
      { dataDir, convertFbxFn },
    );
    expect(uploadedFbx.avatar.build.backend).toBe('metahuman');
    expect(convertFbxFn).toHaveBeenCalledWith(
      expect.stringMatching(/input\.fbx$/),
      expect.objectContaining({ allowExternalTextures: false }),
    );
  });

  it('preserves explicit procedural backend across metadata-only edits and omitted-backend instructions', async () => {
    const emptyCache = await mkdtemp(join(tmpdir(), 'portos-mhr-empty-'));
    try {
      const created = await createHumanoidAvatar(
        { spec: { name: 'Studio Lead', style: 'realistic' }, backend: 'procedural' },
        { dataDir, mhrAssetsDir: emptyCache, allowDownload: false },
      );
      expect(created.avatar.build.backend).toBe('procedural');
      expect(created.avatar.build.requestedBackend).toBe('procedural');

      const glbPath = await getHumanoidAvatarGlbPath(created.avatar.id, { dataDir });
      const beforeGlb = await readFile(glbPath);
      const beforeBuiltAt = created.avatar.build.builtAt;

      // Metadata-only edit (rename) must not rebuild GLB or change backend
      const renamed = await updateHumanoidAvatar(
        created.avatar.id,
        { spec: { name: 'Studio Lead Renamed' } },
        { dataDir, mhrAssetsDir: emptyCache, allowDownload: false },
      );
      expect(renamed.avatar.spec.name).toBe('Studio Lead Renamed');
      expect(renamed.avatar.build.backend).toBe('procedural');
      expect(renamed.avatar.build.builtAt).toBe(beforeBuiltAt);
      const afterRenameGlb = await readFile(glbPath);
      expect(Buffer.compare(beforeGlb, afterRenameGlb)).toBe(0);

      // Instruction update with omitted backend must preserve procedural instead of switching to MHR
      const instructed = await updateHumanoidAvatar(
        created.avatar.id,
        { instructions: 'wear a green hoodie' },
        { dataDir, mhrAssetsDir: emptyCache, allowDownload: false },
      );
      expect(instructed.avatar.build.backend).toBe('procedural');
      expect(instructed.avatar.build.requestedBackend).toBe('procedural');
      expect(instructed.avatar.spec.outfit.top).toBe('hoodie');
    } finally {
      await rm(emptyCache, { recursive: true, force: true });
    }
  });

  it('refreshes an older procedural mesh only on request, preserving the saved auto fallback without a download', async () => {
    const options = { dataDir, mhrAssetsDir: dataDir };
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected download'));
    try {
      const { avatar } = await createHumanoidAvatar(
        { spec: { style: 'realistic' }, backend: 'auto', allowDownload: false }, options,
      );
      const glbPath = await getHumanoidAvatarGlbPath(avatar.id, options);
      await writeFile(glbPath, 'older mesh');
      const saved = await updateHumanoidAvatar(avatar.id, { rebuild: false }, options);
      expect(saved.avatar.modelUrl).toBe(avatar.modelUrl);
      expect(await readFile(glbPath, 'utf8')).toBe('older mesh');

      const { avatar: refreshed } = await updateHumanoidAvatar(avatar.id, { rebuild: true }, options);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(refreshed.modelUrl).not.toBe(avatar.modelUrl);
      expect(refreshed.spec).toEqual(avatar.spec);
      expect(refreshed.build).toMatchObject({
        backend: 'procedural', requestedBackend: 'auto', fallbackFrom: 'mhr', fallbackReason: avatar.build.fallbackReason,
      });
      expect(inspectVoiceRigGlb(await readFile(glbPath)).morphCount).toBe(19);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('only marks a procedural avatar attached to the Cast entry holding its current build', async () => {
    const attachMediaFn = vi.fn(async ({ ingredientId }) => ({ media_key: `${ingredientId}.glb` }));
    const options = { dataDir, attachMediaFn };
    const { avatar } = await createHumanoidAvatar({ backend: 'procedural', castIngredientId: 'guide', attachToCast: true }, options);
    expect(avatar.castMediaKey).toBe('guide.glb');

    const rebuilt = await updateHumanoidAvatar(avatar.id, { rebuild: true }, options);
    expect(rebuilt.avatar.spec.castIngredientId).toBe('guide');
    expect(rebuilt.avatar.castMediaKey).toBeNull();
    expect(attachMediaFn).toHaveBeenCalledTimes(1);

    const attached = await updateHumanoidAvatar(avatar.id, { castIngredientId: 'pilot', attachToCast: true }, options);
    expect(attached.avatar.castMediaKey).toBe('pilot.glb');
    const detached = await updateHumanoidAvatar(avatar.id, { castIngredientId: null }, options);
    expect(detached.avatar.castMediaKey).toBeNull();
    expect((await getHumanoidAvatar(avatar.id, options)).castMediaKey).toBeNull();
    expect(attachMediaFn).toHaveBeenCalledTimes(2);
  });

  it('preserves the latest model and name across overlapping rebuild and Cast writes', async () => {
    const { avatar } = await createHumanoidAvatar({ backend: 'procedural' }, { dataDir });
    const attachMediaFn = vi.fn(async () => ({ mediaKey: 'cast-guide.glb' }));
    const [rebuilt, renamed] = await Promise.all([
      updateHumanoidAvatar(avatar.id, { spec: { body: { heightCm: 195 } } }, { dataDir }),
      updateHumanoidAvatar(avatar.id, { spec: { name: 'Guide' }, castIngredientId: 'guide', attachToCast: true }, { dataDir, attachMediaFn }),
    ]);
    expect(renamed.avatar.modelUrl).toBe(rebuilt.avatar.modelUrl);
    expect(renamed.avatar.spec).toMatchObject({ name: 'Guide', body: { heightCm: 195 } });
    expect(renamed.avatar.castMediaKey).toBe('cast-guide.glb');
    const bytes = await readFile(await getHumanoidAvatarGlbPath(avatar.id, { dataDir }));
    expect(attachMediaFn.mock.calls[0][0].dataBase64).toBe(bytes.toString('base64'));
    expect(await getHumanoidAvatar(avatar.id, { dataDir })).toEqual(renamed.avatar);
  });

  it('threads mhrAssetsDir and allowDownload=false with zero network fetches and surfaces fallback reason', async () => {
    const emptyCache = await mkdtemp(join(tmpdir(), 'portos-mhr-nofetch-'));
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const created = await createHumanoidAvatar(
        { spec: { name: 'Offline Realistic', style: 'realistic' }, backend: 'auto' },
        { dataDir, mhrAssetsDir: emptyCache, allowDownload: false },
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(created.avatar.build.backend).toBe('procedural');
      expect(created.avatar.build.fallbackFrom).toBe('mhr');
      expect(created.avatar.build.fallbackReason).toContain('download is disabled');
      expect(created.avatar.build.fallbackReason).not.toContain(emptyCache);

      // Existing records may still contain the absolute cache path.
      const recordPath = join(dataDir, created.avatar.id, 'record.json');
      const prior = JSON.parse(await readFile(recordPath, 'utf8'));
      prior.build.fallbackReason = `MHR assets not found in ${emptyCache} and download is disabled`;
      await writeFile(recordPath, JSON.stringify(prior));
      expect((await listHumanoidAvatars({ dataDir }))[0].build.fallbackReason).toBe(created.avatar.build.fallbackReason);

      // Explicit mhr regeneration when offline must fail without overwriting previous GLB
      const glbPath = await getHumanoidAvatarGlbPath(created.avatar.id, { dataDir });
      const prevBytes = await readFile(glbPath);
      await expect(
        updateHumanoidAvatar(
          created.avatar.id,
          { spec: { outfit: { top: 'suit' } }, backend: 'mhr' },
          { dataDir, mhrAssetsDir: emptyCache, allowDownload: false },
        ),
      ).rejects.toThrow(/download is disabled/i);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(Buffer.compare(prevBytes, await readFile(glbPath))).toBe(0);
    } finally {
      fetchSpy.mockRestore();
      await rm(emptyCache, { recursive: true, force: true });
    }
  });

  it('cancels MetaHuman import before the commit boundary without publishing an avatar, and retry publishes only one', async () => {
    const synthGlb = buildSyntheticMetaHumanGlb();
    const fbxPath = join(dataDir, 'large_metahuman.fbx');
    await writeFile(fbxPath, Buffer.from('synthetic-fbx-header'));

    const abortController = new AbortController();
    let converterSignal = null;
    const convertFbxFn = vi.fn(async (_path, { signal } = {}) => {
      converterSignal = signal;
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        // Simulate a slow Blender conversion that finishes only if not cancelled.
        setTimeout(() => resolve(synthGlb), 5000);
      });
    });

    const firstImport = importMetaHumanAvatar(
      { name: 'Cancelled Hero', sourcePath: fbxPath, allowLocalPath: true },
      { dataDir, convertFbxFn, signal: abortController.signal },
    );

    // Wait until converter has started, then cancel.
    await vi.waitFor(() => expect(convertFbxFn).toHaveBeenCalledTimes(1));
    abortController.abort();

    await expect(firstImport).rejects.toMatchObject({ name: 'AbortError' });
    expect(converterSignal?.aborted).toBe(true);
    expect(await listHumanoidAvatars({ dataDir })).toHaveLength(0);

    // Retrying with a fresh request publishes exactly one avatar (no duplicate from the cancelled run).
    const retryImport = await importMetaHumanAvatar(
      { name: 'Retried Hero', sourcePath: fbxPath, allowLocalPath: true },
      { dataDir, convertFbxFn: vi.fn(async () => synthGlb) },
    );
    expect(retryImport.avatar.spec.name).toBe('Retried Hero');
    const listed = await listHumanoidAvatars({ dataDir });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(retryImport.avatar.id);
  });

  it('cancels an in-flight rebuild before persisting so saved avatar and subsequent edits are not overwritten', async () => {
    const { avatar } = await createHumanoidAvatar({ spec: { name: 'Initial', body: { heightCm: 170 } }, backend: 'procedural' }, { dataDir });
    const glbPath = await getHumanoidAvatarGlbPath(avatar.id, { dataDir });
    const initialGlb = await readFile(glbPath);

    // Abort an update whose MHR download is still in flight; it must not fall back to procedural or overwrite the record.
    const emptyCache = await mkdtemp(join(tmpdir(), 'portos-mhr-cancel-'));
    const abortController = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, { signal } = {}) => new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));

    try {
      const slowRebuild = updateHumanoidAvatar(
        avatar.id,
        { spec: { name: 'Stale Rebuild', style: 'realistic', body: { heightCm: 199 } }, backend: 'auto', allowDownload: true },
        { dataDir, mhrAssetsDir: emptyCache, signal: abortController.signal },
      );

      await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
      abortController.abort();

      await expect(slowRebuild).rejects.toMatchObject({ name: 'AbortError' });

      // Saved avatar record and GLB remain untouched.
      const unchanged = await getHumanoidAvatar(avatar.id, { dataDir });
      expect(unchanged.spec.name).toBe('Initial');
      expect(unchanged.spec.body.heightCm).toBe(170);
      expect(Buffer.compare(initialGlb, await readFile(glbPath))).toBe(0);

      // A subsequent edit commits cleanly without interference from the cancelled rebuild.
      const newerEdit = await updateHumanoidAvatar(
        avatar.id,
        { spec: { name: 'After Cancel', body: { heightCm: 182 } }, backend: 'procedural' },
        { dataDir },
      );
      expect(newerEdit.avatar.spec.name).toBe('After Cancel');
      expect(newerEdit.avatar.spec.body.heightCm).toBe(182);
    } finally {
      fetchSpy.mockRestore();
      await rm(emptyCache, { recursive: true, force: true });
    }
  });

  it('cancels createHumanoidAvatar when aborted before persistence and writes zero avatars', async () => {
    const abortController = new AbortController();
    abortController.abort();

    await expect(
      createHumanoidAvatar({ spec: { name: 'Never Created' }, backend: 'procedural' }, { dataDir, signal: abortController.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(await listHumanoidAvatars({ dataDir })).toHaveLength(0);
  });
});

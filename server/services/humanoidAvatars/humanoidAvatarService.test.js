import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { METAHUMAN_LICENSE_NOTICE } from '../../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { serializeGlb } from '../../lib/humanoidAvatars/metahumanImport.js';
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
      { dataDir },
    );
    expect(updated.avatar.spec.style).toBe('realistic');
    expect(updated.avatar.spec.outfit.top).toBe('hoodie');
    expect(updated.avatar.spec.outfit.topColor).toBe('#9e2626');
    expect(updated.avatar.history).toHaveLength(2);

    const listed = await listHumanoidAvatars({ castIngredientId: 'cast-elena', dataDir });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.avatar.id);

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

    // Metadata update preserves the imported MetaHuman GLB
    const renamed = await updateHumanoidAvatar(
      imported.avatar.id,
      { spec: { name: 'Nova Hero v2' } },
      { dataDir },
    );
    expect(renamed.avatar.spec.name).toBe('Nova Hero v2');
    expect(renamed.avatar.build.backend).toBe('metahuman');
    expect(await readFile(glbPath)).toEqual(storedBytes);

    // Procedural reshape instructions are rejected for MetaHumans
    await expect(
      updateHumanoidAvatar(imported.avatar.id, { instructions: 'make taller with red hoodie' }, { dataDir }),
    ).rejects.toMatchObject({ status: 400, code: 'METAHUMAN_READ_ONLY_GEOMETRY' });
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
});

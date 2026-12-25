import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inspectVoiceRigGlb } from '../../lib/voice/riggedAvatar.js';
import {
  attachHumanoidAvatarToCast,
  createHumanoidAvatar,
  deleteHumanoidAvatar,
  getHumanoidAvatar,
  getHumanoidAvatarGlbPath,
  listHumanoidAvatars,
  updateHumanoidAvatar,
} from './humanoidAvatarService.js';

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

    // Iterative instruction update
    const updated = await updateHumanoidAvatar(
      created.avatar.id,
      { instructions: 'change to red hoodie and realistic style' },
      { dataDir },
    );
    expect(updated.avatar.spec.style).toBe('realistic');
    expect(updated.avatar.spec.outfit.top).toBe('hoodie');
    expect(updated.avatar.spec.outfit.topColor).toBe('#9e2626');
    expect(updated.avatar.history).toHaveLength(2);

    // Filter by Cast ingredient id
    const listed = await listHumanoidAvatars({ castIngredientId: 'cast-elena', dataDir });
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.avatar.id);

    // Explicit attach-cast call
    const attached = await attachHumanoidAvatarToCast(created.avatar.id, { dataDir, attachMediaFn });
    expect(attached.media.mediaKey).toBe('cast-model-123.glb');
    expect(attachMediaFn).toHaveBeenCalledTimes(2);

    // Delete cleans up record
    await deleteHumanoidAvatar(created.avatar.id, { dataDir });
    await expect(getHumanoidAvatar(created.avatar.id, { dataDir })).rejects.toMatchObject({ status: 404 });
  });
});

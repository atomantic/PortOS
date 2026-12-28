/**
 * Open a shot's saved scene (renders/<shot>/shot.blend, written when "save
 * .blend" is on) in the Blender application, with the operator-checked
 * executable. The file is the film's own build; scripts embedded in it stay off.
 */
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { launchDetached } from '../../lib/launchDetached.js';
import { assertInsideWithoutSymlinks, blenderRefusal, blenderShotDir, blenderWorkspaceDir } from './workspace.js';
import { requireExecutableFilmSource } from './owner.js';

export async function openBlenderShot(owner, shotId) {
  await requireExecutableFilmSource(owner);
  const blend = join(blenderShotDir(owner, shotId), 'shot.blend');
  await assertInsideWithoutSymlinks(blenderWorkspaceDir(owner), blend);
  const info = await lstat(blend).catch(() => null);
  if (!info?.isFile()) {
    throw blenderRefusal('This shot has no saved .blend. Turn on "Save each shot\'s .blend when it renders" in the film settings and render the shot again.', 'MUSIC_VIDEO_BLENDER_NO_BLEND', 404);
  }
  const { resolveBlenderTool } = await import('../codeAnimation/execution.js');
  const tool = await resolveBlenderTool();
  await launchDetached(tool.executable, ['--disable-autoexec', blend]).catch((error) => {
    throw blenderRefusal(`Blender did not start: ${error.message}`, 'MUSIC_VIDEO_BLENDER_OPEN_FAILED', 500);
  });
  console.log(`🧊 Opened Blender film shot ${shotId} of ${owner.id.slice(0, 11)} in Blender ${tool.version}`);
  return { opened: true, blenderVersion: tool.version };
}

/** What a shot's Code section (scene/SceneCode.jsx) asks of the server: versions of the code, and drawing the shot from it. */

import {
  copyIntoMusicVideoShotCode,
  deleteMusicVideoShotCodeVersion,
  forkMusicVideoShotCode,
  renderMusicVideoShotCode,
  switchMusicVideoShotCode,
} from '../../../services/apiMusicVideo.js';

/**
 * Each waits for the shot's field saves in flight (`settled`), so the server acts on the code the page shows, and
 * rejects with the reason, which its caller tells. All but `render` change the shot through `boardEdit`.
 */
export function shotCodeActions({ boardEdit, settled }) {
  const afterSaves = async (sceneId, send) => {
    const saves = await settled(sceneId);
    // The save said why itself.
    if (saves?.some(({ value }) => value === false)) throw Object.assign(new Error('The shot could not be saved'), { toasted: true });
    return send();
  };
  const edit = (sceneId, send) => afterSaves(sceneId, () => boardEdit(send));
  return {
    fork: (sceneId) => edit(sceneId, (id, options) => forkMusicVideoShotCode(id, sceneId, options)),
    switchTo: (sceneId, version) => edit(sceneId, (id, options) => switchMusicVideoShotCode(id, sceneId, version, options)),
    copy: (sceneId, version, path) => edit(sceneId, (id, options) => copyIntoMusicVideoShotCode(id, sceneId, version, path, options)),
    remove: (sceneId, version) => edit(sceneId, (id, options) => deleteMusicVideoShotCodeVersion(id, sceneId, version, options)),
    render: (projectId, sceneId, run) => afterSaves(sceneId, () => renderMusicVideoShotCode(projectId, sceneId, run, { silent: true })),
  };
}

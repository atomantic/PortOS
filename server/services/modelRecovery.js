import { recoverInterruptedModels as recoverImageTo3d } from './imageTo3d/db.js';
import { recoverInterruptedModels as recoverThreejsModels } from './threejsModels/db.js';

function logRecovered(label, result) {
  if (result.recovered > 0) console.log(`🧊 Recovered ${result.recovered} interrupted ${label}`);
  return result;
}

export const recoverInterruptedImageTo3dModels = async () =>
  logRecovered('image-to-3D render(s)', await recoverImageTo3d());

export const recoverInterruptedThreejsModels = async () =>
  logRecovered('Three.js model generation(s)', await recoverThreejsModels());

/** A Blender model build cannot survive the PortOS process: mark it failed (nothing is rebuilt) and put back the source a run was replacing. */
export async function recoverInterruptedBlenderModels() {
  const [{ recoverInterruptedBlenderModelBuilds }, { restoreReplacedSources }] = await Promise.all([
    import('./blenderModels/build.js'), import('./blenderModels/replacedSource.js'),
  ]);
  const builds = logRecovered('Blender model build(s)', await recoverInterruptedBlenderModelBuilds());
  logRecovered('Blender model source(s)', await restoreReplacedSources());
  return builds;
}

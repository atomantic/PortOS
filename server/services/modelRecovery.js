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

/** A Blender model build cannot survive the PortOS process; mark it failed (nothing is rebuilt). */
export async function recoverInterruptedBlenderModels() {
  const { recoverInterruptedBlenderModelBuilds } = await import('./blenderModels/build.js');
  return logRecovered('Blender model build(s)', await recoverInterruptedBlenderModelBuilds());
}

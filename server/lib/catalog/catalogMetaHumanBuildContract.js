/** Server-owned Cast MetaHuman modeling task identity, workspace binding and manifest digest contract. */

import { join } from 'node:path';

export const CAST_METAHUMAN_BUILD_TASK = 'cast-metahuman-build';
export const CAST_METAHUMAN_BUILD_STALE = 'CAST_METAHUMAN_BUILD_STALE';
const RUN_PREFIX = 'task-cast-metahuman-';
export const isCastMetaHumanBuildRunId = id => typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

export const isCastMetaHumanBuildTask = task => task?.metadata?.analysisType === CAST_METAHUMAN_BUILD_TASK
  || task?.metadata?.taskAnalysisType === CAST_METAHUMAN_BUILD_TASK || (typeof task?.id === 'string' && task.id.startsWith(RUN_PREFIX));

export function castMetaHumanBuildTaskId(runId) {
  if (!isCastMetaHumanBuildRunId(runId)) throw new Error('Invalid MetaHuman modeling run id');
  return RUN_PREFIX + runId;
}

export function castMetaHumanBuildDirectory(dataRoot, runId) {
  if (!isCastMetaHumanBuildRunId(runId)) throw new Error('Invalid MetaHuman modeling run id');
  return join(dataRoot, 'humanoid-avatar-builds', runId);
}

export function hasCastMetaHumanBuildBinding(task) {
  const meta = task?.metadata;
  return meta?.analysisType === CAST_METAHUMAN_BUILD_TASK && isCastMetaHumanBuildRunId(meta.castMetaHumanBuildRunId)
    && task.id === castMetaHumanBuildTaskId(meta.castMetaHumanBuildRunId)
    && typeof meta.castIngredientId === 'string' && Boolean(meta.castIngredientId)
    && typeof meta.targetInstanceId === 'string' && Boolean(meta.targetInstanceId)
    && typeof meta.castMetaHumanBuildManifestSha256 === 'string' && /^[0-9a-f]{64}$/.test(meta.castMetaHumanBuildManifestSha256);
}

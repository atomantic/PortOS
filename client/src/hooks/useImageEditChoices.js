/**
 * The "Edit with" choices for a reference-driven image edit (`lib/imageEditChoices.js`).
 *
 * Built from the enabled image backends, the downloaded local models and the Runway models the account can run.
 */

import { useEffect, useMemo, useState } from 'react';
import useImageRenderSettings from './useImageRenderSettings.js';
import { useRunwayCatalog } from './useRunwayCatalog.js';
import { getImageModelStatuses, listImageModels } from '../services/apiImageVideo.js';
import { IMAGE_GEN_MODE } from '../lib/imageGenBackends';
import { imageEditChoices } from '../lib/imageEditChoices.js';

// Local models whose weights are known to be missing would only fail; a model with no status row
// (a self-managed runtime) is kept and its own pre-flight decides.
async function loadReadyLocalModels() {
  const [models, statuses] = await Promise.all([
    listImageModels({ silent: true }),
    getImageModelStatuses().catch(() => []),
  ]);
  const missing = new Set((Array.isArray(statuses) ? statuses : []).filter((row) => row?.cached === false).map((row) => row.id));
  return (Array.isArray(models) ? models : []).filter((model) => !missing.has(model.id));
}

/** @returns {Array<{ mode:string, label:string, options:Array<{ value:string, label:string, request:object }> }>} */
export default function useImageEditChoices() {
  const { backends } = useImageRenderSettings({ needsInputImages: true });
  const hasLocal = backends.some((backend) => backend.id === IMAGE_GEN_MODE.LOCAL);
  const hasRunway = backends.some((backend) => backend.id === IMAGE_GEN_MODE.RUNWAY);
  const { imageModels: runwayModels } = useRunwayCatalog(hasRunway);
  const [localModels, setLocalModels] = useState([]);

  useEffect(() => {
    if (!hasLocal) return undefined;
    let alive = true;
    loadReadyLocalModels().then((models) => { if (alive) setLocalModels(models); }).catch(() => {});
    return () => { alive = false; };
  }, [hasLocal]);

  return useMemo(() => imageEditChoices({
    backends,
    localModels: hasLocal ? localModels : [],
    runwayModels: hasRunway ? runwayModels : [],
  }), [backends, hasLocal, localModels, hasRunway, runwayModels]);
}

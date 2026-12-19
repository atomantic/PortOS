// Re-export of `server/lib/modelScanTarget.js` — the single definition of
// Hugging Face scan target parsing and record keys, so client and server cannot drift.
export { isHfRepoId, modelScanKey, scanTargetFromModelId } from '../../../server/lib/modelScanTarget.js';

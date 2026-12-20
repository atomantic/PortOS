/** Validate and privately stage a native DAW STORE ZIP64 before publication. */
import { stageStoredBundle } from '../../lib/projectBundles/stageStoredBundle.js';
import { DAW_MANIFEST_MAX_BYTES, parseDawBundleManifest } from './bundle.js';

/** The callback may use the staged source paths only until it returns. */
export function withStagedDawBundleZip64(path, operation, { signal } = {}) {
  return stageStoredBundle(path, { label: 'DAW', signal, manifestMaxBytes: DAW_MANIFEST_MAX_BYTES, parseManifest: parseDawBundleManifest },
    (plan, { archiveHash, sources }) => operation({ ...plan, contents: sources }, archiveHash));
}

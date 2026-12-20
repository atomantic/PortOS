/** Validate and privately stage a native Film STORE ZIP64 before publication. */
import { stageStoredBundle } from '../../lib/projectBundles/stageStoredBundle.js';
import { FILM_MANIFEST_MAX_BYTES, validateFilmBundleEnvelope } from './filmBundleArchive.js';
import { planFilmBundleManifest } from './filmBundleImportPlan.js';
import { validateFilmBundleForRestore } from './filmBundleImport.js';

/** The callback receives validated source paths which remain private and exist only until it returns. */
export function withStagedFilmBundleZip64(path, operation, { signal } = {}) {
  return stageStoredBundle(path, {
    label: 'Film',
    signal,
    manifestMaxBytes: FILM_MANIFEST_MAX_BYTES,
    parseManifest: raw => validateFilmBundleEnvelope(raw, { staged: true }),
    // Domain and source-reference validation runs before extracting any media; `sources` fills in afterwards.
    validateBeforeExtract: (manifest, sources) => {
      const plan = planFilmBundleManifest(manifest, sources);
      validateFilmBundleForRestore(plan);
      return plan;
    },
  }, (plan, { archiveHash }) => operation(plan, archiveHash));
}

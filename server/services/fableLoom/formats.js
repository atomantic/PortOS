/**
 * Re-export shim. The format vocabulary and its prompt contracts moved to
 * `server/lib/fableLoom/fableLoomFormats.js` so `lib/fableLoom/fableLoomValidation.js` can read them
 * without importing upward into services (issue #4901). They were always a leaf
 * module; only the address changed. Existing deep imports keep working.
 */

export {
  LOOM_FORMATS,
  LOOM_FORMAT_DEFAULT,
  isLoomFormat,
  asLoomFormat,
  sceneFormatContract,
  narrationFormatContract,
  loomFormatLabel,
} from '../../lib/fableLoom/fableLoomFormats.js';

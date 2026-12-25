import { avatarModelQuerySchema } from '../lib/voice/voiceValidation.js';
import { Router } from '../lib/http/index.js';
import { validateRequest } from '../lib/validateRequest.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { PATHS, pathExists } from '../lib/fileUtils.js';
import {
  AVATAR_VARIANT_PATTERN,
  RIGGED_VARIANT_PREFIX,
  isAnimatedRecordReady,
  parseRiggedVariant,
  riggedVariantForId,
} from '../lib/avatarVariants.js';
import { ServerError, asyncHandler, getErrorCode } from '../lib/errorHandler.js';
import { buildClipCoverage } from '../services/rigging/clipCapabilities.js';
import { retargetRunPaths } from '../services/rigging/retarget.js';
import { getModel, listModels } from '../services/imageTo3d/db.js';

const router = Router();
const AVATAR_DIR = join(PATHS.data, 'avatar');
const AVATAR_PATH = join(AVATAR_DIR, 'model.glb');

// Resolve a requested variant filename to an absolute path inside AVATAR_DIR.
// Only [a-z0-9-] basenames are allowed (no slashes, no dots, no traversal),
// and the .glb extension is appended server-side — so a malicious `?variant`
// can never escape the avatar directory.
function resolveVariant(variant) {
  if (!variant || typeof variant !== 'string') return AVATAR_PATH;
  if (!AVATAR_VARIANT_PATTERN.test(variant)) return null;
  return join(AVATAR_DIR, `${variant}.glb`);
}

// Resolve a `rigged-<modelId>` spelling to the record's published animated GLB
// (#5894). The id passed the shared charset guard in `parseRiggedVariant`, so
// the joins below cannot escape the record dir; the retarget id comes from the
// stored record (not the request) and is re-checked for the same reason. Only
// a record whose retarget verified at publish time resolves — anything else
// (unknown id, rig-only, failed, in-flight) is a 404, never a half-animated file.
async function resolveRiggedVariant(variant) {
  const modelId = parseRiggedVariant(variant);
  if (!modelId) return null;
  const record = await getModel(modelId);
  if (!isAnimatedRecordReady(record)) return null;
  const { retargetId } = record.retarget;
  if (!AVATAR_VARIANT_PATTERN.test(retargetId)) return null;
  return retargetRunPaths({ recordDir: join(PATHS.imageTo3d, modelId), retargetId }).publishedGlb;
}

// Resolve any `?variant=` to an absolute GLB path, or null when unresolvable.
// Rigged spellings are checked FIRST: `rigged-<id>` also satisfies the file
// charset, so falling through to the file branch would 404 a selectable
// record against a filename that was never meant to exist.
async function resolveAvatarPath(variant) {
  if (typeof variant === 'string' && variant.startsWith(RIGGED_VARIANT_PREFIX)) {
    return resolveRiggedVariant(variant);
  }
  return resolveVariant(variant);
}

const isRiggedSpelling = (variant) => typeof variant === 'string' && variant.startsWith(RIGGED_VARIANT_PREFIX);

router.head('/model.glb', asyncHandler(async (req, res) => {
  const { variant } = validateRequest(avatarModelQuerySchema, req.query);
  const path = await resolveAvatarPath(variant);
  if (!path) return res.status(404).end();
  // Single async stat off the event loop, doubling as the existence check —
  // a missing/removed file (TOCTOU) just resolves null → 404.
  const s = await stat(path).catch(() => null);
  if (!s) return res.status(404).end();
  res.set('Content-Type', 'model/gltf-binary');
  res.set('Content-Length', String(s.size));
  res.set('Cache-Control', 'public, max-age=60');
  return res.status(200).end();
}));

router.get('/model.glb', asyncHandler(async (req, res) => {
  const { variant } = validateRequest(avatarModelQuerySchema, req.query);
  const path = await resolveAvatarPath(variant);
  if (!path || !(await pathExists(path))) {
    // A missing model is the normal pre-generation state, not a server fault.
    const severity = 'warning';
    if (isRiggedSpelling(variant)) {
      throw new ServerError('That animated character is not available. Rig and animate the record first.', { status: 404, severity });
    }
    throw new ServerError('No avatar model configured. Drop a GLB at data/avatar/model.glb', { status: 404, severity });
  }
  res.set('Content-Type', 'model/gltf-binary');
  res.set('Cache-Control', 'public, max-age=60');
  // Guard against TOCTOU: if the file is removed between existsSync() and
  // createReadStream(), the stream emits 'error' — handle it instead of crashing.
  const stream = createReadStream(path);
  stream.on('error', (err) => {
    console.warn(`⚠️ Avatar stream error: ${err.code || err.message}`);
    if (!res.headersSent) {
      // The stream 'error' fires outside the asyncHandler promise chain, so a
      // throw here would crash the process instead of bubbling to
      // errorMiddleware. Emit the SAME { error, code, timestamp } envelope
      // errorMiddleware stamps everywhere else so clients see a consistent shape.
      const status = err.code === 'ENOENT' ? 404 : 500;
      res.status(status).json({
        error: 'Avatar model unavailable',
        code: getErrorCode(status),
        timestamp: Date.now()
      });
    } else {
      res.destroy(err);
    }
  });
  stream.pipe(res);
}));

// One selector entry for a ready animated record: the `?variant=` spelling
// that selects it, the avatar-route URL that serves it (variant-guarded and
// HEAD-probeable, unlike the raw `/data` mount), the retargeted clip name, and
// the server-computed CoS-state coverage so selectors can show what the
// character covers without re-deriving the vocabulary client-side.
const riggedAvatarEntry = (record) => {
  const variant = riggedVariantForId(record.id);
  const clip = typeof record?.retarget?.clip === 'string' && record.retarget.clip ? record.retarget.clip : null;
  return {
    id: record.id,
    name: record.name || record.id,
    variant,
    assetUrl: variant ? `/api/avatar/model.glb?variant=${encodeURIComponent(variant)}` : null,
    clip,
    coverage: buildClipCoverage(clip ? [clip] : []),
  };
};

const DB_UNAVAILABLE_CODES = new Set([
  'DATABASE_UNAVAILABLE',
  'DATABASE_MAINTENANCE',
  'DATABASE_RESTORE_RECOVERY',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
]);

const isDatabaseUnavailableError = (err) =>
  DB_UNAVAILABLE_CODES.has(err?.code)
  || (err?.status === 503 && typeof err?.code === 'string' && err.code.startsWith('DATABASE_'));

// The animated records the avatar selectors may offer. Read-only: a DB list
// filtered to verified retargets, each carrying its coverage — an empty list
// (no records, none animated yet) is the normal fresh-install answer, not an error.
// When PostgreSQL is unreachable, degrade cleanly to an empty list rather than
// failing startup with HTTP 503 so built-in avatars remain usable.
router.get('/rigged', asyncHandler(async (_req, res) => {
  let records;
  try {
    records = await listModels();
  } catch (err) {
    if (isDatabaseUnavailableError(err)) {
      console.log(`⚠️ Rigged avatars degraded — database unavailable (${err.code || err.message})`);
      return res.json({ records: [], degraded: true, reason: err.code || 'DATABASE_UNAVAILABLE' });
    }
    throw err;
  }
  const ready = records.filter(isAnimatedRecordReady).map(riggedAvatarEntry).filter((entry) => entry.variant);
  res.json({ records: ready });
}));

export default router;

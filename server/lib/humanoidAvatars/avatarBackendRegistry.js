/**
 * Pluggable humanoid avatar backend registry.
 *
 * Registered entries:
 * - `mhr`        : Meta Momentum Human Rig v1.2.2 (Apache 2.0) — default for `realistic` style
 * - `mpfb2`      : Optional headless Blender MakeHuman/MPFB2 CC0 backend (#27027) (alias: `makehuman`)
 * - `procedural` : PortOS Procedural Humanoid Builder (MIT) — default for `stylized` style & offline fallback
 * - `metahuman`  : Epic MetaHuman DCC import slot (populated by MetaHuman import workflow)
 */

import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildMhrHumanoidGlb } from './mhrHumanoidGlb.js';
import { MHR_LICENSE_LABEL } from './mhrAssets.js';
import { buildMpfb2HumanoidGlb } from './mpfb2HumanoidGlb.js';
import { isMpfb2AvailableSync, MPFB2_LICENSE_LABEL } from './mpfb2Runtime.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';

const registry = new Map();

const BACKEND_ALIASES = Object.freeze({
  makehuman: 'mpfb2',
});

function normalizeBackendId(backend) {
  if (!backend || typeof backend !== 'string') return 'auto';
  const clean = backend.trim().toLowerCase();
  return BACKEND_ALIASES[clean] || clean;
}

function registerAvatarBackend(id, definition) {
  if (!id || typeof id !== 'string') throw new Error('Backend id is required');
  if (!definition || typeof definition !== 'object') throw new Error('Backend definition is required');
  registry.set(id, {
    id,
    label: definition.label || id,
    license: definition.license || 'MIT',
    available: typeof definition.available === 'function' ? definition.available : Boolean(definition.available),
    description: definition.description || '',
    build: typeof definition.build === 'function' ? definition.build : null,
  });
}

function isEntryAvailable(entry, options) {
  if (!entry) return false;
  return typeof entry.available === 'function' ? Boolean(entry.available(options)) : Boolean(entry.available);
}

export function listAvatarBackends(options = {}) {
  return [...registry.values()].map(({ build: _build, available, ...meta }) => ({
    ...meta,
    available: typeof available === 'function' ? Boolean(available(options)) : Boolean(available),
  }));
}

/**
 * Resolve which backend id should build a given spec.
 * - `auto` selects `mpfb2` for `realistic` when Blender + MPFB2 are installed,
 *   otherwise `mhr` for `realistic` style and `procedural` for `stylized`.
 * - Explicit backend ids are returned directly (with `makehuman` aliased to `mpfb2`).
 */
export function resolveAvatarBackendId(requestedBackend, rawSpec, options = {}) {
  const spec = normalizeAvatarSpec(rawSpec);
  const normalized = normalizeBackendId(requestedBackend);
  if (normalized === 'auto') {
    if (spec.style === 'realistic') {
      if (isEntryAvailable(registry.get('mpfb2'), options)) return 'mpfb2';
      if (isEntryAvailable(registry.get('mhr'), options)) return 'mhr';
    }
    return 'procedural';
  }
  return normalized;
}

/**
 * Build a humanoid avatar GLB using the registered backend.
 * - When `requestedBackend === 'auto'`, falls back cleanly (`mpfb2 -> mhr -> procedural`)
 *   when Blender/MPFB2 or MHR assets are unavailable.
 * - When `requestedBackend === 'mpfb2'` and `options.allowFallback === true`,
 *   falls back cleanly to `procedural` if Blender/MPFB2 is unavailable.
 */
export async function buildHumanoidAvatarGlb(rawSpec, options = {}) {
  const spec = normalizeAvatarSpec(rawSpec);
  const requested = normalizeBackendId(options.backend || 'auto');
  const resolvedId = resolveAvatarBackendId(requested, spec, options);
  const entry = registry.get(resolvedId);

  if (!entry) {
    const err = new Error(`Unknown humanoid avatar backend: "${resolvedId}"`);
    err.code = 'UNKNOWN_AVATAR_BACKEND';
    err.status = 400;
    throw err;
  }

  if (!entry.build) {
    if (requested === 'auto') {
      const fallback = registry.get('procedural');
      if (fallback?.build) return fallback.build(spec, options);
    }
    const err = new Error(
      `Humanoid avatar backend "${resolvedId}" is not available yet (${entry.description || 'unavailable'}).`,
    );
    err.code = 'AVATAR_BACKEND_UNAVAILABLE';
    err.status = 501;
    throw err;
  }

  if (requested === 'auto' && resolvedId === 'mpfb2' && options.allowFallback !== false) {
    try {
      return await entry.build(spec, options);
    } catch (mpfbErr) {
      const mhr = registry.get('mhr');
      if (mhr?.build && isEntryAvailable(mhr, options)) {
        try {
          const result = await mhr.build(spec, options);
          return {
            ...result,
            fallbackFrom: 'mpfb2',
            fallbackReason: mpfbErr?.message || String(mpfbErr),
          };
        } catch {
          // Fall through to procedural below.
        }
      }
      const fallback = registry.get('procedural');
      if (!fallback?.build) throw mpfbErr;
      const result = await fallback.build(spec, options);
      return {
        ...result,
        fallbackFrom: 'mpfb2',
        fallbackReason: mpfbErr?.message || String(mpfbErr),
      };
    }
  }

  if (requested === 'auto' && resolvedId === 'mhr' && options.allowFallback !== false) {
    try {
      return await entry.build(spec, options);
    } catch (err) {
      const fallback = registry.get('procedural');
      if (!fallback?.build) throw err;
      const result = await fallback.build(spec, options);
      return {
        ...result,
        fallbackFrom: 'mhr',
        fallbackReason: err?.message || String(err),
      };
    }
  }

  if (requested === 'mpfb2' && options.allowFallback === true) {
    try {
      return await entry.build(spec, options);
    } catch (err) {
      if (err?.code !== 'AVATAR_BACKEND_UNAVAILABLE') throw err;
      const fallback = registry.get('procedural');
      if (!fallback?.build) throw err;
      const result = await fallback.build(spec, options);
      return {
        ...result,
        fallbackFrom: 'mpfb2',
        fallbackReason: err?.message || String(err),
      };
    }
  }

  return entry.build(spec, options);
}

registerAvatarBackend('procedural', {
  label: 'Procedural (MIT)',
  license: 'MIT',
  available: true,
  description: 'Fast built-in MIT parametric humanoid generator (default for stylized avatars).',
  build: async (spec) => buildProceduralHumanoidGlb(spec),
});

registerAvatarBackend('mhr', {
  label: 'Meta MHR v1.2.2 (Apache 2.0)',
  license: MHR_LICENSE_LABEL,
  available: true,
  description: 'Realistic Meta Momentum Human Rig body downloaded on first use (default for realistic avatars).',
  build: (spec, options) => buildMhrHumanoidGlb(spec, options),
});

registerAvatarBackend('mpfb2', {
  label: 'MakeHuman / MPFB2 (Blender CC0)',
  license: MPFB2_LICENSE_LABEL,
  available: (options) => isMpfb2AvailableSync(options),
  description: 'Headless Blender MakeHuman/MPFB2 backend exporting CC0-1.0 rigged GLBs (#27027).',
  build: (spec, options) => buildMpfb2HumanoidGlb(spec, options),
});

registerAvatarBackend('metahuman', {
  label: 'Epic MetaHuman Import',
  license: 'Epic MetaHuman EULA',
  available: false,
  description: 'Epic MetaHuman DCC import workflow (provided by MetaHuman import backend).',
});

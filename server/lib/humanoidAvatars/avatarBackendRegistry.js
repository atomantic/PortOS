/**
 * Pluggable humanoid avatar backend registry.
 *
 * Registered entries:
 * - `mhr`        : Meta Momentum Human Rig v1.2.2 (Apache 2.0) — default for `realistic` style
 * - `procedural` : PortOS Procedural Humanoid Builder (MIT) — default for `stylized` style & offline fallback
 * - `metahuman`  : Epic MetaHuman DCC import slot (populated by MetaHuman import workflow)
 * - `makehuman`  : Optional headless Blender MakeHuman/MPFB2 CC0 follow-up backend (#27027)
 */

import { normalizeAvatarSpec } from './humanoidAvatarSpec.js';
import { buildMhrHumanoidGlb } from './mhrHumanoidGlb.js';
import { MHR_LICENSE_LABEL } from './mhrAssets.js';
import { buildProceduralHumanoidGlb } from './proceduralHumanoidGlb.js';

const registry = new Map();

const BACKEND_ALIASES = Object.freeze({
  mpfb2: 'makehuman',
});

export function normalizeBackendId(backend) {
  if (!backend || typeof backend !== 'string') return 'auto';
  const clean = backend.trim().toLowerCase();
  return BACKEND_ALIASES[clean] || clean;
}

export function registerAvatarBackend(id, definition) {
  if (!id || typeof id !== 'string') throw new Error('Backend id is required');
  if (!definition || typeof definition !== 'object') throw new Error('Backend definition is required');
  registry.set(id, {
    id,
    label: definition.label || id,
    license: definition.license || 'MIT',
    available: Boolean(definition.available),
    description: definition.description || '',
    build: typeof definition.build === 'function' ? definition.build : null,
  });
}

export function getAvatarBackend(id) {
  const normalized = normalizeBackendId(id);
  return registry.get(normalized) || null;
}

export function listAvatarBackends() {
  return [...registry.values()].map(({ build: _build, ...meta }) => meta);
}

/**
 * Resolve which backend id should build a given spec.
 * - `auto` selects `mhr` for `realistic` style and `procedural` for `stylized`.
 * - Explicit backend ids are returned directly.
 */
export function resolveAvatarBackendId(requestedBackend, rawSpec) {
  const spec = normalizeAvatarSpec(rawSpec);
  const normalized = normalizeBackendId(requestedBackend);
  if (normalized === 'auto') {
    return spec.style === 'realistic' && registry.get('mhr')?.available ? 'mhr' : 'procedural';
  }
  return normalized;
}

/**
 * Build a humanoid avatar GLB using the registered backend.
 * When `requestedBackend === 'auto'` and `mhr` fails (for example, offline
 * without cached MHR assets), falls back cleanly to `procedural`.
 */
export async function buildHumanoidAvatarGlb(rawSpec, options = {}) {
  const spec = normalizeAvatarSpec(rawSpec);
  const requested = normalizeBackendId(options.backend || 'auto');
  const resolvedId = resolveAvatarBackendId(requested, spec);
  const entry = registry.get(resolvedId);

  if (!entry) {
    const err = new Error(`Unknown humanoid avatar backend: "${resolvedId}"`);
    err.code = 'UNKNOWN_AVATAR_BACKEND';
    err.status = 400;
    throw err;
  }

  if (!entry.available || !entry.build) {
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

registerAvatarBackend('metahuman', {
  label: 'Epic MetaHuman Import',
  license: 'Epic MetaHuman EULA',
  available: false,
  description: 'Epic MetaHuman DCC import workflow (provided by MetaHuman import backend).',
});

registerAvatarBackend('makehuman', {
  label: 'MakeHuman / MPFB2 (Optional)',
  license: 'CC0-1.0',
  available: false,
  description: 'Optional headless Blender MakeHuman/MPFB2 backend (#27027).',
});

/**
 * `buildProviderGraphPreview({providers})` makes a read-only preview of the
 * connections, harness bindings and routes that existing provider records imply.
 */

import { providerModeGroups } from '../aiToolkit/internal/providerModes.js';
import {
  connectionBucketKey,
  providerConnectionProfile,
  sameConnectionIdentity,
  withoutConnectionOwnedFields,
} from './providerConnections.js';
import {
  graphHarnessId,
  harnessForProvider,
  providerRouteMode,
  toCanonicalModelName,
} from './providerHarnesses.js';

/**
 * READ-ONLY import preview for the provider connection graph (#6366).
 *
 * Given the provider records this install already runs, this answers what
 * connections, harness bindings and executable routes an import WOULD create —
 * and which records it leaves unmanaged (an isolated route gets no binding). It
 * persists nothing, migrates nothing, and changes no execution path.
 * `graphFromPreview` in `providerGraphRecords.js` turns a preview into the
 * durable graph rows.
 *
 * Two invariants make the preview trustworthy rather than merely informative:
 *
 *   1. **Every original route ID survives.** `routes` has exactly one entry per
 *      input provider, and each route retains its route-owned record plus
 *      connection-owned fields so the original record can be reconstructed —
 *      settings, pins, secrets and unknown custom fields included. A preview
 *      that cannot round-trip an install is a preview that would lose data on
 *      import.
 *   2. **Automatic grouping is limited to PROVEN same-harness siblings.** The
 *      binding grouping is `providerModeGroups` — the already-shipped
 *      CLI/TUI pairing — and nothing else. Two harnesses reaching one daemon
 *      are never merged automatically: cross-harness sharing requires an
 *      explicit link.
 *
 * Nothing here performs I/O. Building a preview must never make a generation
 * call, probe a backend or launch a runtime.
 */

// --- builder ----------------------------------------------------------------

/** Attach secret-bearing internals so a stray `JSON.stringify` cannot leak them. */
function hide(target, props) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, enumerable: false, configurable: true });
  }
  return target;
}

/**
 * Canonical/executable model mapping for one route.
 *
 * An alias resolves only when the harness's own adapter maps the candidate back
 * to the exact stored string, so a bare `example-model` saved on an OpenCode
 * route — which needs its `<namespace>/` prefix to execute, and could equally
 * be a fully-qualified id for some other backend — is skipped rather than
 * rewritten. That verified round-trip is also why two DIFFERENT stored strings
 * can never claim one canonical name: `modelMap` is keyed by canonical, so a
 * literal duplicate collapses and nothing else can collide.
 */
function resolveRouteModels(provider) {
  const stored = Array.isArray(provider?.models) ? provider.models : [];
  const modelMap = {};

  for (const entry of stored) {
    const { canonical, executable, resolved } = toCanonicalModelName(provider, entry);
    if (resolved) modelMap[canonical] = executable;
  }

  return { modelMap };
}

/** A record's model catalog as a connection-level catalog with an honest state. */
function connectionCatalog(models) {
  // `[]` on a provider record cannot distinguish "never fetched" from
  // "fetched and legitimately empty", so it reads as `unknown` rather than
  // claiming a successful empty result the record does not attest to.
  return models.length > 0 ? { state: 'known', models } : { state: 'unknown', models: [] };
}

/**
 * Build the read-only import preview for a set of provider records.
 *
 * @param {{providers?: object[]}} data
 * @returns {object} preview — secret-bearing internals are non-enumerable
 */
export function buildProviderGraphPreview({ providers = [] } = {}) {
  const records = Array.isArray(providers) ? providers.filter((p) => p && typeof p === 'object' && p.id) : [];
  const connections = [];
  const bindings = [];
  const routes = [];
  const buckets = new Map();
  const variantsByBinding = new Map();

  const isolate = (group) => {
    for (const provider of group) {
      routes.push(hide({
        providerId: provider.id,
        bindingId: null,
        ...resolveRouteModels(provider),
        mode: providerRouteMode(provider),
      }, { record: provider, routeRecord: provider, owned: null }));
    }
  };

  for (const group of providerModeGroups(records)) {
    const lead = group.find((provider) => provider.type === 'cli') || group[0];
    const harness = harnessForProvider(lead);
    const profiles = group.map((provider) => providerConnectionProfile(provider));
    const leadProfile = profiles[group.indexOf(lead)];

    // A sibling whose transport or credentials read differently from the lead's
    // is not the same connection, however conventional its id looks.
    // A record whose `type` names no executable mode cannot become a route.
    const isolated = profiles.some((profile) => profile.reasons.length > 0)
      || profiles.some((profile) => !sameConnectionIdentity(profile, leadProfile))
      || group.some((provider) => !providerRouteMode(provider));
    if (isolated) {
      isolate(group);
      continue;
    }

    // The registry names a direct API record's harness `direct` (#7562); the
    // graph stores it as `NULL`, and this is the one translation point.
    const harnessId = graphHarnessId(harness?.id);
    const bucketKey = connectionBucketKey(harnessId, leadProfile);
    const bucket = buckets.get(bucketKey) || [];
    // A record that declares NO transport (a vendor subscription harness, say)
    // offers no evidence about which backend it reaches, so it never shares a
    // connection with another group — matching endpoints is the only thing that
    // may make two records one connection, and "both named nothing" is not a
    // match. Its connection is exclusive to this binding.
    const sharable = Object.keys(leadProfile.transports).length > 0;
    let connection = sharable
      ? bucket.find((candidate) => sameConnectionIdentity(candidate.profile, leadProfile))
      : null;
    if (!connection) {
      connection = hide({
        id: `conn:${harnessId ?? 'api'}:${lead.id}`,
        kind: leadProfile.kind,
        label: String(lead.name || lead.id),
        transports: leadProfile.transports,
        catalog: connectionCatalog([]),
      }, { profile: leadProfile, harnessId });
      connections.push(connection);
      if (sharable) buckets.set(bucketKey, [...bucket, connection]);
    }

    // The connection's catalog is the union of what its bindings observe, by
    // canonical name — a shared catalog, never a per-route one.
    const resolvedModels = group.map((provider) => resolveRouteModels(provider));
    const unionModels = [...new Set([
      ...connection.catalog.models,
      ...resolvedModels.flatMap((resolved) => Object.keys(resolved.modelMap)),
    ])];
    connection.catalog = connectionCatalog(unionModels);

    // UNIQUE(connection_id, harness_id, variant_key): the first binding on a
    // connection is `default`; a second custom configuration of the same
    // harness on the same connection is a distinct labeled variant, never a
    // merge that would discard one of its executable route IDs.
    const variantScope = `${connection.id}|${harnessId ?? ''}`;
    const taken = variantsByBinding.get(variantScope) || [];
    // Prefixed so a provider literally named `default` cannot collide with the
    // first binding's reserved key.
    const variantKey = taken.length === 0 ? 'default' : `variant:${lead.id}`;
    variantsByBinding.set(variantScope, [...taken, variantKey]);

    const binding = {
      id: `binding:${lead.id}`,
      variantKey,
      connectionId: connection.id,
      harnessId,
      label: String(lead.name || lead.id),
      // OR across proven siblings, matching `unifyProviderModes`. Consent flags
      // never participate — they are per-route and never granted by grouping.
      enabled: group.some((provider) => provider.enabled === true),
      selectedModels: unionModels,
    };
    bindings.push(binding);

    for (const [index, provider] of group.entries()) {
      const profile = profiles[index];
      routes.push(hide({
        providerId: provider.id,
        bindingId: binding.id,
        ...resolvedModels[index],
        mode: providerRouteMode(provider),
      }, {
        record: provider,
        routeRecord: withoutConnectionOwnedFields(provider, profile.owned),
        owned: profile.owned,
      }));
    }
  }

  const preview = {
    connections,
    bindings,
    routes,
  };

  const violations = providerGraphUniquenessViolations(preview);
  if (violations.length > 0) {
    throw new Error(`Provider graph preview violates uniqueness: ${violations.join('; ')}`);
  }
  return preview;
}

/**
 * The uniqueness constraints the durable schema in #6367 will enforce, checked
 * here so a preview can never propose a graph the database would reject.
 *
 * @returns {string[]} one message per violation; empty means valid
 */
export function providerGraphUniquenessViolations(preview) {
  const violations = [];
  const seen = (label, keys) => {
    const counts = new Map();
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    for (const [key, count] of counts) if (count > 1) violations.push(`${label} ${key} x${count}`);
  };

  seen('route provider_id', preview.routes.map((route) => route.providerId));
  seen('connection id', preview.connections.map((connection) => connection.id));
  seen('binding id', preview.bindings.map((binding) => binding.id));
  seen('(binding_id, mode)', preview.routes
    .filter((route) => route.bindingId)
    .map((route) => `${route.bindingId}|${route.mode}`));
  seen('(connection_id, harness_id, variant_key)', preview.bindings
    .filter((binding) => binding.harnessId !== null)
    .map((binding) => `${binding.connectionId}|${binding.harnessId}|${binding.variantKey}`));
  // The partial unique index for null-harness (direct API) bindings.
  seen('(connection_id, variant_key) [api]', preview.bindings
    .filter((binding) => binding.harnessId === null)
    .map((binding) => `${binding.connectionId}|${binding.variantKey}`));
  return violations;
}

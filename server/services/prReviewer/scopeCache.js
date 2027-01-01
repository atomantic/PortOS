/**
 * One concern: a short per-app memory of `resolvePrReviewerTargetScope`, for the callers that only DISPLAY
 * what it decides (the PRs/MRs tab painting a per-row Review button).
 *
 * A cold resolve spawns `gh repo view`, a login lookup and collaborator-permission probes per app. Remembering
 * the resolved scope for the same TTL as the list it annotates lets a warm `GET /api/apps/pull-requests` skip all
 * of them. Only a resolved (`ok`) scope is stored, so a transient forge failure retries on the next read. The
 * queue-a-review and Do:Review routes keep calling the uncached `resolvePrReviewerTargetScope`: they act on
 * trust, so they never read a remembered answer.
 */
import { createForgeListCache } from '../../lib/github/forgeListCache.js';
import { resolvePrReviewerTargetScope } from '../prReviewerSecurity.js';

const scopeCache = createForgeListCache({ shouldCache: entry => entry?.scope?.ok === true });

/**
 * Single-flight, briefly remembered scope for `app`. The entry carries the repo path and account pin it was
 * resolved for, so editing either misses the cache instead of serving another repo's scope.
 */
export async function resolvePrReviewerTargetScopeCached(app, { refresh = false, interactive = false } = {}) {
  const signature = `${app?.repoPath ?? ''}\0${app?.forgeAccount ?? ''}`;
  const read = (forceRefresh) => scopeCache.get(
    app.id,
    async () => ({
      signature,
      scope: await resolvePrReviewerTargetScope(app, ...(interactive ? [{ interactive: true }] : [])),
    }),
    { refresh: forceRefresh },
  );
  const entry = await read(refresh);
  return entry.signature === signature ? entry.scope : (await read(true)).scope;
}

/** Drop one app's remembered scope after a mutation under its pull requests. */
export const invalidatePrReviewerTargetScope = (appId) => scopeCache.invalidate(appId);
export const resetPrReviewerTargetScopeCache = () => scopeCache.clear();

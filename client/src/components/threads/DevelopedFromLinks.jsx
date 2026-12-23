/** DevelopedFromLinks — "Developed from" link to the idea or sketch a screenplay or Music Video was developed from (#24710), or the conversation a Writers Room work was opened from (#25758). Reads threads of every status, so a finished thread still names its source. */

import { useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { listThreads } from '../../services/apiBrainThreads.js';
import { listCatalogIngredientsByIds } from '../../services/apiCatalog.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { liveThreadRefs } from '../../lib/threadRefLinks.js';
import { threadRefUrl } from '../../lib/threadRefKinds.js';

const THREAD_EVENTS = ['brain:threads:changed'];

export default function DevelopedFromLinks({ kind, id }) {
  // The thread list returns raw refs without the Catalog type, so one batched lookup keeps only `idea` ingredients (a character, place or object on the same thread is not a source idea).
  const fetchSources = useCallback(async () => {
    const res = await listThreads({ refKind: kind, refId: String(id), resolve: 'links' }, { silent: true });
    const threads = (Array.isArray(res?.threads) ? res.threads : []).map((thread) => ({ ...thread, refs: liveThreadRefs(thread) }));
    const ingredientIds = [...new Set(threads.flatMap((thread) => (thread.refs || [])
      .filter((ref) => ref.kind === 'catalog.ingredient').map((ref) => ref.id)))];
    const ideaIds = new Set();
    if (ingredientIds.length) {
      const ingredients = await listCatalogIngredientsByIds(ingredientIds, { silent: true });
      for (const ingredient of ingredients) if (ingredient?.type === 'idea') ideaIds.add(ingredient.id);
    }
    return { threads, ideaIds };
  }, [kind, id]);
  const { data, loading } = useSocketResource(fetchSources, { events: THREAD_EVENTS, resourceKey: `${kind}:${id}` });
  if (loading || !data) return null;
  const links = [];
  const seen = new Set();
  for (const thread of data.threads) {
    for (const ref of thread.refs || []) {
      const url = ['brain.idea', 'creative.sketch'].includes(ref.kind) || (kind === 'work' && ref.kind === 'brain.memory') ? threadRefUrl(ref.kind, ref.id)
        : ref.kind === 'catalog.ingredient' && data.ideaIds.has(ref.id) ? threadRefUrl(ref.kind, ref.id, { catalogType: 'idea' }) : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      links.push({ url, label: ref.label || ref.id });
    }
  }
  if (!links.length) return null;
  return (
    <p className="w-full text-xs text-port-text-muted">
      Developed from:{' '}
      {links.map((link, index) => (
        <span key={link.url}>
          {index > 0 && ', '}
          <Link to={link.url} className="text-port-accent hover:underline">{link.label}</Link>
        </span>
      ))}
    </p>
  );
}

/** DevelopedFromLinks — "Developed from" link to the idea a screenplay or Music Video was developed from (#24710). Reads threads of every status, so a finished thread still names its source. */

import { useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { listThreads } from '../../services/apiBrainThreads.js';
import useListResource from '../../hooks/useListResource';
import { threadRefUrl } from '../../lib/threadRefKinds.js';

export default function DevelopedFromLinks({ kind, id }) {
  const fetchThreads = useCallback(
    () => listThreads({ refKind: kind, refId: String(id) }, { silent: true })
      .then((res) => (Array.isArray(res?.threads) ? res.threads : [])),
    [kind, id],
  );
  const { items, state } = useListResource(fetchThreads);
  if (state !== 'ready') return null;
  const links = [];
  const seen = new Set();
  for (const thread of items) {
    for (const ref of thread.refs || []) {
      const url = ref.kind === 'brain.idea' ? threadRefUrl(ref.kind, ref.id)
        : ref.kind === 'catalog.ingredient' ? threadRefUrl(ref.kind, ref.id, { catalogType: 'idea' }) : null;
      if (!url || seen.has(url)) continue;
      seen.add(url);
      links.push({ url, label: ref.label || ref.id });
    }
  }
  if (!links.length) return null;
  return (
    <p className="w-full text-xs text-gray-500">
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

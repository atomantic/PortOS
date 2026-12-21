/** DevelopedAsLinks — "Developed as" links to the screenplays, Music Videos and Storyboards that open threads reference for an idea (#24598). */

import { useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { listThreads } from '../../services/apiBrainThreads.js';
import useListResource from '../../hooks/useListResource';

// Where each developed-target kind opens; other ref kinds on the thread are not developments.
const TARGET_PATH = {
  work: (id) => `/film/${encodeURIComponent(id)}`,
  'music-video': (id) => `/music-video/${encodeURIComponent(id)}/setup`,
  storyboard: (id) => `/storyboards/${encodeURIComponent(id)}`,
};

export default function DevelopedAsLinks({ kind, id }) {
  // Every status: a finished thread still records the development. useListResource needs a stable fetcher; the refId filter keeps this to threads mentioning this one idea.
  const fetchThreads = useCallback(
    () => listThreads({ refKind: kind, refId: id }, { silent: true })
      .then((res) => (Array.isArray(res?.threads) ? res.threads : [])),
    [kind, id],
  );
  const { items, state } = useListResource(fetchThreads);
  if (state !== 'ready') return null;
  const links = [];
  const seen = new Set();
  for (const thread of items) {
    for (const ref of thread.refs || []) {
      const path = TARGET_PATH[ref.kind]?.(ref.id);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      links.push({ path, label: ref.label || ref.id });
    }
  }
  if (!links.length) return null;
  return (
    <p className="mt-1 text-xs text-gray-500">
      Developed as:{' '}
      {links.map((link, index) => (
        <span key={link.path}>
          {index > 0 && ', '}
          <Link to={link.path} className="text-port-accent hover:underline">{link.label}</Link>
        </span>
      ))}
    </p>
  );
}

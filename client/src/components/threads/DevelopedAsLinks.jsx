/** DevelopedAsLinks — "Developed as" links to the screenplays, Music Videos, Storyboards and Story Builder stories that open threads reference for an idea (#24598). */

import { useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { listThreads } from '../../services/apiBrainThreads.js';
import { useSocketResource } from '../../hooks/useSocketResource';
import { liveThreadRefs } from '../../lib/threadRefLinks.js';

const THREAD_EVENTS = ['brain:threads:changed'];

// Where each developed-target kind opens; other ref kinds on the thread are not developments.
// A work that is not a screenplay opens in the Writers Room, which only its resolved `url` knows.
const TARGET_PATH = {
  work: (id, url) => url || `/film/${encodeURIComponent(id)}`,
  'music-video': (id) => `/music-video/${encodeURIComponent(id)}/setup`,
  storyboard: (id) => `/storyboards/${encodeURIComponent(id)}`,
  'story-builder': (id) => `/story-builder/${encodeURIComponent(id)}/idea`,
};

/** `threads` (optional) supplies a caller's batched lookup, so a list of cards issues one request instead of one each. */
export default function DevelopedAsLinks({ kind, id, threads }) {
  const supplied = Array.isArray(threads);
  // Every status: a finished thread still records the development. The refId filter keeps this to threads mentioning this one idea.
  const fetchThreads = useCallback(
    () => listThreads({ refKind: kind, refId: id, resolve: 'links' }, { silent: true })
      .then((res) => (Array.isArray(res?.threads) ? res.threads : [])),
    [kind, id],
  );
  const { data, loading } = useSocketResource(fetchThreads, { events: THREAD_EVENTS, resourceKey: `${kind}:${id}`, enabled: !supplied });
  const items = supplied ? threads : data;
  if (!items || (!supplied && loading)) return null;
  const links = [];
  const seen = new Set();
  for (const thread of items) {
    for (const ref of liveThreadRefs(thread)) {
      const path = TARGET_PATH[ref.kind]?.(ref.id, ref.url);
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

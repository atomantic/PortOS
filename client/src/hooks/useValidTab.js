/**
 * Resolve the active tab from the `:tab` URL param against a TABS list, falling back to a default on
 * invalid/missing.
 *
 * Use when: Any tabbed page whose tab lives in the URL — don't re-roll the `new Set(TABS.map(...))`
 * guard.
 */

import { useMemo } from 'react';
import { useParams } from '../lib/router/index.js';

/**
 * Resolve the active tab for a tabbed page from the `:tab` URL param.
 * Returns the param when it names a real tab, otherwise `fallback` — so a
 * hand-edited or stale deep link degrades to the default tab instead of a
 * blank view. Accepts the page's TABS array (`{ id }` objects) or plain id
 * strings.
 */
export function useValidTab(tabs, fallback) {
  const { tab } = useParams();
  const validIds = useMemo(
    () => new Set(tabs.map((t) => (typeof t === 'string' ? t : t.id))),
    [tabs],
  );
  return validIds.has(tab) ? tab : fallback;
}

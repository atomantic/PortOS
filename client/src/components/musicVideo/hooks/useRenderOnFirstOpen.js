import { useCallback, useState } from 'react';

/**
 * A native `<details>` that renders its body on first open and keeps it mounted afterwards, so a
 * closed section costs no DOM while typed input and scroll position survive closing and reopening.
 * `ids` are the element ids a URL fragment may name here (the section's own and any inside it): a
 * fragment naming one renders the body at once. `onToggle` goes on the `<details>`, which fires for
 * the director's click and for a script that sets `open`. Spread `foldProps` on the element.
 */
export function useRenderOnFirstOpen({ open = false, ids = [] }) {
  const [rendered, setRendered] = useState(() => open || ids.includes(window.location.hash.slice(1)));
  const onToggle = useCallback((event) => { if (event.currentTarget.open) setRendered(true); }, []);
  const reveal = useCallback(() => setRendered(true), []);
  return { rendered, reveal, foldProps: { onToggle } };
}

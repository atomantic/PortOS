/**
 * `useCopied` — copy to the clipboard and hold a transient "Copied" tick.
 *
 * Use when: a button owns its own copy confirmation. Failures toast through
 * `copyToClipboard`; a caller that only needs a toast calls that directly.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { copyToClipboard } from '../lib/clipboard.js';
import useLatestRequest from './useLatestRequest.js';

const COPIED_RESET_MS = 2000;

// `copiedKey` is the key of the last successful copy (`true` when no key is
// given), or null once the tick expires. Lists pass their row id as the key.
export default function useCopied() {
  const [copiedKey, setCopiedKey] = useState(null);
  const timerRef = useRef(null);
  const begin = useLatestRequest();

  useEffect(() => () => clearTimeout(timerRef.current), []);

  const copy = useCallback(async (text, key = true, successMessage = null) => {
    const isCurrent = begin();
    const ok = await copyToClipboard(text, successMessage);
    // A slower earlier write, or one outliving the component, must not move the tick.
    if (!isCurrent()) return ok;
    clearTimeout(timerRef.current);
    // A failed write drops any earlier tick so it cannot read as this one succeeding.
    setCopiedKey(ok ? key : null);
    if (ok) timerRef.current = setTimeout(() => setCopiedKey(null), COPIED_RESET_MS);
    return ok;
  }, [begin]);

  return [copiedKey, copy];
}

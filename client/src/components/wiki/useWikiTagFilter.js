import { useEffect, useMemo, useState } from 'react';
import { getNotesVaultTags } from '../../services/apiNotes.js';

export default function useWikiTagFilter(vaultId, tag) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);

  const scope = useMemo(() => ({ vaultId, tag, attempt }), [vaultId, tag, attempt]);
  useEffect(() => {
    if (!scope.tag) return;
    let current = true;
    getNotesVaultTags(scope.vaultId, { tag: scope.tag, silent: true })
      .then(data => {
        if (!Array.isArray(data?.paths)) throw new Error('Invalid tag results');
        if (current) setResult({ scope, paths: new Set(data.paths), skipped: data.skippedUnavailable || 0 });
      })
      .catch(() => { if (current) setResult({ scope, error: true }); });
    return () => { current = false; };
  }, [scope]);

  return {
    result: result?.scope === scope ? result : null,
    retry: () => setAttempt(value => value + 1),
  };
}

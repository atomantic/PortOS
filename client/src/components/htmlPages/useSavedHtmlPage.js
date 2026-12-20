import { useEffect, useState } from 'react';
import { getHtmlPageRun } from '../../services/apiHtmlPages.js';

/** The page's own <title>, as plain text, when it has one. */
export const pageTitle = (html) => {
  const raw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''))?.[1] || '';
  const text = raw.replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
  return text || null;
};

export default function useSavedHtmlPage(runId, index) {
  const [state, setState] = useState({ runId, run: null, error: null });
  useEffect(() => {
    let active = true;
    if (!runId || !Number.isSafeInteger(index) || index < 0) return undefined;
    getHtmlPageRun(runId, { silent: true })
      .then((run) => { if (active) setState({ runId, run, error: null }); })
      .catch((error) => { if (active) setState({ runId, run: null, error }); });
    return () => { active = false; };
  }, [runId, index]);
  const { run, error } = state.runId === runId ? state : {};
  return {
    run,
    page: run?.pages?.[index],
    status: error
      ? (error.status === 404 ? 'That run no longer exists.' : `Could not load this page: ${error.message}`)
      : (run || !Number.isSafeInteger(index) || index < 0) ? 'That page has no HTML to show.' : 'Loading…',
  };
}

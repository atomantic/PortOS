import { useCallback, useEffect, useRef, useState } from 'react';
import { EXPLORE_ROUND_DEFAULT } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { startExploreRound, writeExploreVariations } from '../../services/apiExplorer';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonSession, safeRemoveSession, safeWriteJsonSession } from '../../lib/safeStorage';

const BLANK_LINES = Array.from({ length: EXPLORE_ROUND_DEFAULT }, () => '');

// One place a round is started from (the board, or one picked image). Pending
// renders survive a reload in session storage until their image lands.
export default function useExploreRound(scope) {
  const mounted = useMounted();
  const inFlight = useRef(false);
  const selection = defaultModelSelection(useDefaultModel());
  const pendingKey = `explorer_pending_${scope}`;
  const [pending, setPending] = useState(() => safeReadJsonSession(pendingKey, []) || []);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [written, setWritten] = useState(null);
  useEffect(() => {
    if (pending.length) safeWriteJsonSession(pendingKey, pending); else safeRemoveSession(pendingKey);
  }, [pendingKey, pending]);

  const recordPending = (jobs, aspect) => {
    if (mounted.current) setPending((prev) => [...prev, ...jobs.map((job) => ({ jobId: job.jobId, variation: job.variation || '', aspect }))]);
  };

  // `subject` is `{ kind, prompt }` or `{ kind, parent, note }`; `render` the image options; `aspect` the placeholders' shape.
  const start = async (subject, render, { vary, aspect }) => {
    if (inFlight.current) return false;
    inFlight.current = true; setError(''); setNotice(''); setWritten(null);
    let lines = BLANK_LINES;
    try {
      if (vary) {
        setBusy('Writing variations…');
        const result = await writeExploreVariations({ ...subject, count: EXPLORE_ROUND_DEFAULT,
          ...(selection.providerId ? { providerId: selection.providerId } : {}),
          ...(selection.model ? { model: selection.model } : {}),
          ...(selection.effort ? { effort: selection.effort } : {}),
        }, { silent: true }).catch((err) => {
          if (mounted.current) setNotice(`The variations were not written (${err.message || 'the provider failed'}), so these options render as written.`);
          return null;
        });
        if (result) {
          lines = result.lines;
          if (mounted.current) setWritten({ sentPrompt: result.sentPrompt, additions: result.promptAdditions || [], prompt: subject.prompt || subject.note || '' });
        }
      }
      if (mounted.current) setBusy('Queueing options…');
      const result = await startExploreRound({ ...subject, ...render, lines }, { silent: true });
      if (!result?.jobs?.length) throw new Error('The round queued no renders');
      recordPending(result.jobs, aspect);
      return true;
    } catch (err) {
      // A partly admitted round keeps its queued options running: show them.
      if (Array.isArray(err.context?.jobs) && err.context.jobs.length) recordPending(err.context.jobs, aspect);
      if (mounted.current) setError(err.message || 'Could not start the round');
      return false;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy('');
    }
  };

  const drop = useCallback((jobId) => setPending((prev) => prev.filter((p) => p.jobId !== jobId)), []);
  const fail = useCallback((jobId, status, reason) => {
    setError(reason || (status === 'canceled' ? 'An option was canceled.' : 'An option failed to render.'));
    drop(jobId);
  }, [drop]);

  return { pending, busy, error, notice, written, start, drop, fail };
}

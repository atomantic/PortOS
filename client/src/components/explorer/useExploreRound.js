import { useCallback, useEffect, useRef, useState } from 'react';
import { EXPLORE_ROUND_DEFAULT } from '../../../../server/lib/conceptExplorer/conceptExplorer.js';
import { startExploreRound, writeExploreVariations } from '../../services/apiExplorer';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import useMounted from '../../hooks/useMounted';
import { safeReadJsonSession, safeRemoveSession, safeWriteJsonSession } from '../../lib/safeStorage';
import { useLocation, useNavigate } from '../../lib/router/index.js';
import { castSubject, exploreAspect, explorePath } from './ExplorerParts';

const BLANK_LINES = Array.from({ length: EXPLORE_ROUND_DEFAULT }, () => '');
const pendingFor = scope => `explorer_pending_${scope}`;
const savedPending = key => {
  const saved = safeReadJsonSession(key, []);
  return Array.isArray(saved) ? saved : [];
};

// One place a round is started from (the board, or one picked image). Pending
// renders survive a reload in session storage until their image lands.
export default function useExploreRound(scope) {
  const mounted = useMounted();
  const inFlight = useRef(false);
  const selection = defaultModelSelection(useDefaultModel());
  const navigate = useNavigate();
  const { state } = useLocation();
  const picked = state?.explorePick?.filename === scope ? state.explorePick : null;
  const pendingKey = pendingFor(scope);
  const [pending, setPending] = useState(() => savedPending(pendingKey));
  const [picking, setPicking] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState(picked?.notice ?? '');
  const [written, setWritten] = useState(picked?.written ?? null);
  useEffect(() => {
    if (pending.length) safeWriteJsonSession(pendingKey, pending); else safeRemoveSession(pendingKey);
  }, [pendingKey, pending]);

  const recordPending = (jobs, aspect, subject) => {
    const options = jobs.map((job) => ({
      jobId: job.jobId, variation: job.variation || '', aspect,
      ...(subject.prompt && { kind: subject.kind, idea: subject.prompt }),
      note: subject.note, castSheet: subject.castSheet, castFeatures: subject.castFeatures, variationLevel: subject.variationLevel,
    }));
    // Pick + 3 starts on the previous page. Hand the jobs to the selected
    // branch before navigating. Page loads and Back must never start jobs.
    if (!mounted.current || (subject.parent && subject.parent !== scope)) {
      const key = pendingFor(subject.parent ?? scope);
      safeWriteJsonSession(key, [...savedPending(key), ...options]);
      return;
    }
    setPending((prev) => [...prev, ...options]);
  };

  // `subject` is `{ kind, prompt }` or `{ kind, parent, note }`; `render` the image options; `aspect` the placeholders' shape.
  const start = async (subject, render, { vary, aspect }) => {
    if (inFlight.current) return false;
    inFlight.current = true; setError(''); setNotice(''); setWritten(null);
    let lines = BLANK_LINES;
    const details = { filename: subject.parent };
    try {
      if (vary) {
        setBusy('Writing variations…');
        const result = await writeExploreVariations({ ...subject, count: EXPLORE_ROUND_DEFAULT,
          ...(selection.providerId ? { providerId: selection.providerId } : {}),
          ...(selection.model ? { model: selection.model } : {}),
          ...(selection.effort ? { effort: selection.effort } : {}),
        }, { silent: true }).catch((err) => {
          details.notice = `The variations were not written (${err.message || 'the provider failed'}), so these options use the built-in directions.`;
          if (mounted.current) setNotice(details.notice);
          return null;
        });
        if (result) {
          lines = result.lines;
          details.written = { sentPrompt: result.sentPrompt, additions: result.promptAdditions || [], prompt: subject.prompt || subject.note || '' };
          if (mounted.current) setWritten(details.written);
        }
      }
      if (mounted.current) setBusy('Queueing options…');
      const result = await startExploreRound({ ...subject, ...render, lines }, { silent: true });
      if (!result?.jobs?.length) throw new Error('The round queued no renders');
      recordPending(result.jobs, aspect, subject);
      if (mounted.current && subject.parent && subject.parent !== scope) {
        navigate(explorePath(subject.parent), { state: { explorePick: details } });
      }
      return true;
    } catch (err) {
      // A partly admitted round keeps its queued options running: show them.
      if (Array.isArray(err.context?.jobs) && err.context.jobs.length) recordPending(err.context.jobs, aspect, subject);
      if (mounted.current) setError(err.message || 'Could not start the round');
      return false;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy('');
    }
  };

  const pick = async (node, options, { features, note, name } = {}) => {
    if (inFlight.current) return;
    if (savedPending(pendingFor(node.filename)).length) {
      navigate(explorePath(node.filename));
      return;
    }
    const sheet = options.castSheet ?? !!node.castSheet;
    const subject = { parent: node.filename, kind: node.kind, ...(note && { note }),
      ...castSubject(node.kind, { ...options, castSheet: sheet }, name ?? node.castSheet?.name ?? '', features ?? node.castFeatures) };
    const render = { imageMode: options.imageMode, imageModelId: options.imageModelId, referenceImageFiles: [] };
    setPicking(node.filename);
    await start(subject, render, { vary: options.vary, aspect: exploreAspect(subject, node) });
    if (mounted.current) setPicking(null);
  };

  const drop = useCallback((jobId) => setPending((prev) => prev.filter((p) => p.jobId !== jobId)), []);
  const fail = useCallback((jobId, status, reason) => {
    setError(reason || (status === 'canceled' ? 'An option was canceled.' : 'An option failed to render.'));
    drop(jobId);
  }, [drop]);

  return { pending, picking, busy, error, notice, written, start, pick, drop, fail };
}

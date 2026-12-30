import { useState, useEffect, useRef, useCallback } from 'react';
import { submitMemoryPractice } from '../../../../services/apiMeatspace.js';
import { shouldIgnoreGlobalKey } from '../../../../lib/a11yKeyboard.js';
import useCompletionSave from '../useCompletionSave';

const INTERACTIVE_ENTER_SELECTOR = [
  'button',
  'a',
  'summary',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="treeitem"]',
  '[role="dialog"]',
  '[role="menu"]',
].join(', ');
const defaultMapResult = r => ({ correct: r.correct, expected: r.expected, answered: r.answered });

export default function useTypedQuizSession({ itemId, mode, totalCount, mapResult = defaultMapResult, onComplete, onPracticeStart }) {
  const [idx, setIdx] = useState(0);
  const [answer, setAnswer] = useState('');
  const [showResult, setShowResult] = useState(null);
  const [results, setResults] = useState([]);
  const [endedEarly, setEndedEarly] = useState(false);
  const [startTime] = useState(Date.now);
  const inputRef = useRef(null);
  const verdictRef = useRef(null);
  const submittedRef = useRef(false);
  const startedRef = useRef(false);

  const isDone = endedEarly || idx >= totalCount;

  const { ensureSaved, saveError } = useCompletionSave(results.length > 0 && isDone, () => [
    () => submitMemoryPractice(itemId, {
      mode, chunkId: null,
      results: results.map(mapResult),
      totalMs: Date.now() - startTime,
    }),
  ]);

  function save(continueDaily) {
    return ensureSaved().then(([r]) => onComplete(r?.mastery, continueDaily));
  }

  useEffect(() => { inputRef.current?.focus(); }, [idx]);
  // The answer input unmounts on submit: hand focus to the verdict region (a non-button, so the still-down Enter cannot activate Next).
  useEffect(() => { if (showResult) verdictRef.current?.focus(); }, [showResult]);

  const next = useCallback(() => {
    submittedRef.current = false;
    setIdx(prev => prev + 1);
    setAnswer('');
    setShowResult(null);
  }, []);

  // While a result is showing the answer input is unmounted, so its Enter
  // handler is gone — bind a window listener so a second Enter advances.
  useEffect(() => {
    if (!showResult) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== 'Enter' || shouldIgnoreGlobalKey(e)) return;
      // shouldIgnoreGlobalKey's button activation guard only checks Space;
      // also ignore Enter on interactive controls and custom ARIA roles.
      if (e.target?.closest?.(INTERACTIVE_ENTER_SELECTOR)) return;
      e.preventDefault();
      next();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showResult, next]);

  function finishEarly() {
    if (results.length === 0) return;
    setShowResult(null);
    setEndedEarly(true);
  }

  function submit(evaluate) {
    if (showResult || submittedRef.current) return;
    submittedRef.current = true;
    if (!startedRef.current) {
      startedRef.current = true;
      onPracticeStart?.();
    }
    const result = evaluate(answer);
    setResults(prev => [...prev, result]);
    setShowResult(result.correct ? 'correct' : 'wrong');
  }

  const firstAttempts = results.filter(r => r.retry !== true);
  const scoredCount = firstAttempts.length;
  const correctCount = firstAttempts.filter(r => r.correct).length;
  const pct = scoredCount ? Math.round((correctCount / scoredCount) * 100) : 0;
  const scoreColor = pct >= 80 ? 'text-port-success' : pct >= 50 ? 'text-port-warning' : 'text-port-error';

  return {
    idx, answer, setAnswer, showResult, results, inputRef, verdictRef,
    isDone, saveError, save, next, finishEarly, submit, correctCount, scoredCount, pct, scoreColor,
  };
}

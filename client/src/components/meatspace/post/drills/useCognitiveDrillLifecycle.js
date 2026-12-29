// Shared lifecycle hook for cognitive drill runners: completion guards, unmount safety, and managed timers.
import { useCallback, useEffect, useRef } from 'react';
import useMounted from '../../../../hooks/useMounted';
import { buildCognitiveResult } from '../cognitiveScoring';

export default function useCognitiveDrillLifecycle({
  type,
  drill,
  onComplete,
  onFinishEarly = null,
  benchmark = null,
  hasProgress = false,
  getQuestions,
  getEarlyQuestions = null,
  onBeforeFinishEarly = null,
}) {
  const startedAtRef = useRef(Date.now());
  const finishedRef = useRef(false);
  const mountedRef = useMounted();
  const timersRef = useRef(new Set());
  const callbacksRef = useRef({ getQuestions, getEarlyQuestions, onBeforeFinishEarly });
  callbacksRef.current = { getQuestions, getEarlyQuestions, onBeforeFinishEarly };

  const clearTimer = useCallback((id) => {
    if (id == null) return;
    clearTimeout(id);
    timersRef.current.delete(id);
  }, []);

  const clearAllTimers = useCallback(() => {
    for (const id of timersRef.current) clearTimeout(id);
    timersRef.current.clear();
  }, []);

  const scheduleTimer = useCallback((fn, delayMs) => {
    const id = setTimeout(() => {
      timersRef.current.delete(id);
      if (!mountedRef.current) return;
      fn();
    }, delayMs);
    timersRef.current.add(id);
    return id;
  }, [mountedRef]);

  useEffect(() => clearAllTimers, [clearAllTimers]);

  const finish = useCallback(() => {
    if (finishedRef.current) return;
    finishedRef.current = true;
    clearAllTimers();
    const questions = callbacksRef.current.getQuestions();
    onComplete(buildCognitiveResult({
      type,
      drill,
      questions,
      totalMs: Date.now() - startedAtRef.current,
    }));
  }, [clearAllTimers, drill, onComplete, type]);

  const finishRef = useRef(finish);
  finishRef.current = finish;

  const finishEarly = useCallback(() => {
    if (finishedRef.current || !onFinishEarly || benchmark) return;
    finishedRef.current = true;
    callbacksRef.current.onBeforeFinishEarly?.();
    clearAllTimers();
    const assemble = callbacksRef.current.getEarlyQuestions || callbacksRef.current.getQuestions;
    const questions = assemble();
    onFinishEarly(buildCognitiveResult({
      type,
      drill,
      questions,
      totalMs: Date.now() - startedAtRef.current,
    }));
  }, [benchmark, clearAllTimers, drill, onFinishEarly, type]);

  const canFinishEarly = Boolean(onFinishEarly) && !benchmark && Boolean(hasProgress);

  return {
    startedAtRef,
    finishedRef,
    mountedRef,
    finish,
    finishRef,
    finishEarly,
    canFinishEarly,
    scheduleTimer,
    clearTimer,
    clearAllTimers,
  };
}

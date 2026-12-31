// Shared lifecycle hook for cognitive drill runners: completion guards, unmount safety, and managed timers.
import { useCallback, useEffect, useRef } from 'react';
import useMounted from '../../../../hooks/useMounted';
import { buildCognitiveResult } from '../cognitiveScoring';

export default function useCognitiveDrillLifecycle({
  type,
  drill,
  onComplete,
  onFinishEarly = null,
  onPracticeStart = null,
  hasCompletedDrills = false,
  benchmark = null,
  hasProgress = false,
  hasEarlyEvidence = null,
  getQuestions,
  getEarlyQuestions = null,
  onBeforeFinishEarly = null,
}) {
  const startedAtRef = useRef(Date.now());
  const finishedRef = useRef(false);
  const practiceStartedRef = useRef(false);
  const mountedRef = useMounted();
  const timersRef = useRef(new Set());
  const callbacksRef = useRef({ getQuestions, getEarlyQuestions, hasEarlyEvidence, onBeforeFinishEarly, onPracticeStart });
  callbacksRef.current = { getQuestions, getEarlyQuestions, hasEarlyEvidence, onBeforeFinishEarly, onPracticeStart };

  const notifyPracticeStart = useCallback(() => {
    if (practiceStartedRef.current) return;
    practiceStartedRef.current = true;
    callbacksRef.current.onPracticeStart?.();
  }, []);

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
    const hasEvidence = callbacksRef.current.hasEarlyEvidence
      ? Boolean(callbacksRef.current.hasEarlyEvidence())
      : callbacksRef.current.getQuestions().length > 0;
    if (!hasEvidence && !hasCompletedDrills) return;
    finishedRef.current = true;
    callbacksRef.current.onBeforeFinishEarly?.();
    clearAllTimers();
    if (!hasEvidence) {
      onFinishEarly();
      return;
    }
    const assemble = callbacksRef.current.getEarlyQuestions || callbacksRef.current.getQuestions;
    const questions = assemble();
    onFinishEarly(buildCognitiveResult({
      type,
      drill,
      questions,
      totalMs: Date.now() - startedAtRef.current,
    }));
  }, [benchmark, clearAllTimers, drill, hasCompletedDrills, onFinishEarly, type]);

  const canFinishEarly = Boolean(onFinishEarly) && !benchmark && (Boolean(hasProgress) || Boolean(hasCompletedDrills));

  return {
    startedAtRef,
    finishedRef,
    mountedRef,
    finish,
    finishRef,
    finishEarly,
    canFinishEarly,
    notifyPracticeStart,
    scheduleTimer,
    clearTimer,
    clearAllTimers,
  };
}

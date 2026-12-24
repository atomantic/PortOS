import { Fragment, useId, useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from '../../lib/router/index.js';
import {
  Sparkles,
  Send,
  SkipForward,
  ArrowRight,
  CheckCircle,
  MessageSquare,
  Copy,
  Check
} from '../icons';
import { getDigitalTwinEnrichQuestion, submitDigitalTwinEnrichAnswer } from '../../services/apiDigitalTwin.js';
import { getActiveProvider } from '../../services/apiDefaultModel.js';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import useCopied from '../../hooks/useCopied';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import useDraftExit from '../../hooks/useDraftExit.js';
import InlineStatus from '../ui/InlineStatus';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import { DIMENSION_LABELS, ENRICHMENT_CATEGORIES, enrichGapPath } from './constants';
import ScaleInput from './ScaleInput';
import { modKey } from '../../lib/platform';

function getUrgencyBadge(confidence) {
  if (confidence < 0.3) return { text: 'Critical', cls: 'text-red-400 bg-red-500/20' };
  if (confidence < 0.5) return { text: 'Important', cls: 'text-orange-400 bg-orange-500/20' };
  return { text: 'Suggested', cls: 'text-yellow-400 bg-yellow-500/20' };
}

function buildContinuationPrompt(dimension, gap) {
  const label = DIMENSION_LABELS[dimension] || dimension;
  const questions = gap?.suggestedQuestions || [];
  const questionLines = questions.map((q, i) => `${i + 1}. ${q}`).join('\n');

  return `I'm building a digital twin personality profile and need to strengthen the "${label}" dimension. My current coverage is weak here.

Please interview me with deep, specific questions about the following aspects:
${questionLines}

For each topic, ask follow-up questions to get concrete examples, not just abstract statements. I want specifics: real situations, actual preferences, and behavioral patterns — not generalities.

After the interview, summarize your findings in a structured format I can paste back into my profile system.`;
}

// The next gap of another category, or this one when there is none: a same-category
// gap has nothing left to ask either.
function nextGapDimension(gaps, category, dimension) {
  const from = gaps.findIndex(g => g.dimension === dimension);
  return gaps.find((g, i) => i > from && g.suggestedCategory && g.suggestedCategory !== category)?.dimension ?? dimension;
}

export default function NextActionBanner({ gaps, status, traits, onRefresh }) {
  const navigate = useNavigate();
  const questionId = useId();
  const [question, setQuestion] = useState(null);
  const [answer, setAnswer] = useState('');
  const [scaleValue, setScaleValue] = useState(null);
  const [loading, setLoading] = useState(false);
  // A rejected question read is not "category exhausted" (a null answer is):
  // keep the gap and offer Retry instead of skipping to the next category.
  const [questionError, setQuestionError] = useState(null);
  const [providerName, setProviderName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // Two shortcut presses can arrive before `submitting` renders.
  const submittingRef = useRef(false);
  // Skipped questions per category. An answer can put another gap first and bring this
  // category back later, so the lists last until the Overview is opened again.
  const skippedRef = useRef({});
  // The same for generated questions, which have no index: their texts.
  const skippedTextsRef = useRef({});
  const [copied, copyPrompt] = useCopied();

  // Named, not numbered: the list changes under the card. Null is the first gap.
  const [currentDimension, setCurrentDimension] = useState(null);

  const hasTraits = traits && Object.keys(traits).length > 0;
  const hasEnrichment = status?.enrichmentProgress?.completedCategories > 0;
  const hasGaps = gaps && gaps.length > 0;

  // Another gap than the first is active once the categories before it are exhausted
  const activeGap = hasGaps ? gaps.find(g => g.dimension === currentDimension) ?? gaps[0] : null;
  const activeCategory = activeGap?.suggestedCategory;
  const activeDimension = activeGap?.dimension;
  const isListBased = activeCategory && ENRICHMENT_CATEGORIES[activeCategory]?.listBased;

  // Start again when another gap comes first
  const firstGapKey = hasGaps ? `${gaps[0].suggestedCategory}:${gaps[0].dimension}` : '';
  useEffect(() => { setCurrentDimension(null); }, [firstGapKey]);

  // Guards against an older in-flight request overwriting state after a newer
  // one has already resolved (e.g. activeCategory changes again mid-fetch).
  const requestIdRef = useRef(0);
  // loadQuestion reads gaps through a ref: the parent re-sets gaps (a new array)
  // after every answer, and a gaps-keyed callback would re-fire the load effect
  // on top of handleSubmit's own load — two question requests (and, once the
  // structured questions run out, two provider calls) per answer.
  const gapsRef = useRef(gaps);
  const providerNameRef = useRef('');
  useEffect(() => { gapsRef.current = gaps; }, [gaps]);

  const loadQuestion = useCallback(async (category, dimension, { generate = false } = {}) => {
    const requestId = ++requestIdRef.current;
    setLoading(true);
    setQuestionError(null);
    const result = await getDigitalTwinEnrichQuestion(category, undefined, undefined, skippedRef.current[category], { silent: true, structuredOnly: !generate, dimension, skippedQuestions: generate ? skippedTextsRef.current[category] : undefined })
      .then((q) => ({ q, error: null }), (error) => ({ q: null, error }));
    if (requestId !== requestIdRef.current) return; // stale response — a newer request superseded this one
    if (result.error) {
      setQuestion(null);
      setQuestionError({ error: result.error instanceof Error ? result.error : new Error('Request failed'), category, generate });
      setLoading(false);
      return;
    }
    const q = result.q;
    // Structured questions ran out on an automatic load: a generated question
    // waits for the user's click (no silent provider call, #14445).
    if (q?.exhausted && !providerNameRef.current) {
      getActiveProvider({ silent: true }).then((provider) => { providerNameRef.current = provider?.name || ''; setProviderName(providerNameRef.current); }, () => {});
    }
    if (!q) {
      // Category exhausted — advance to the next gap with available questions
      setCurrentDimension(nextGapDimension(gapsRef.current ?? [], category, dimension));
      setQuestion(null);
      setLoading(false);
      return;
    }
    setQuestion(q);
    setAnswer('');
    setScaleValue(null);
    setLoading(false);
  }, []);

  // Load a question for the active gap's category (only for Q&A categories). A change of another gap
  // keeps the question and a half-written answer.
  useEffect(() => {
    setQuestion(null);
    setQuestionError(null);
    if (activeCategory && !isListBased) loadQuestion(activeCategory, activeDimension);
  }, [activeCategory, activeDimension, isListBased, loadQuestion]);

  const handleSubmit = async () => {
    if (!question || submittingRef.current) return;
    const isScale = question.questionType === 'scale';

    if (isScale && scaleValue == null) return;
    if (!isScale && !answer.trim()) return;

    submittingRef.current = true;
    setSubmitting(true);

    const payload = {
      questionId: question.questionId,
      category: activeCategory,
      question: question.question
    };

    if (isScale) {
      payload.questionType = 'scale';
      payload.scaleValue = scaleValue;
      payload.scaleQuestionId = question.scaleQuestionId;
    } else {
      payload.questionType = 'text';
      payload.answer = answer.trim();
      payload.dimension = activeDimension;
    }

    const result = await submitDigitalTwinEnrichAnswer(payload).catch(() => null);
    if (!result) {
      submittingRef.current = false;
      setSubmitting(false);
      return;
    }
    toast.success(isScale ? 'Rating saved' : 'Answer saved');
    setAnswer('');
    setScaleValue(null);
    onRefresh?.();
    await loadQuestion(activeCategory, activeDimension);
    submittingRef.current = false;
    setSubmitting(false);
  };

  const handleSkip = () => {
    if (!activeCategory || !question) return;
    const idx = question.questionType === 'scale' ? -(question.scaleIndex + 1) : question.questionIndex;
    // Generated questions have no index: go to the next gap, or offer another one when this is the last.
    if (idx == null) {
      skippedTextsRef.current[activeCategory] = [...(skippedTextsRef.current[activeCategory] ?? []), question.question];
      const next = nextGapDimension(gaps, activeCategory, activeDimension);
      setCurrentDimension(next);
      setAnswer('');
      setQuestion(next === activeDimension ? { category: activeCategory, exhausted: true } : null);
      return;
    }
    skippedRef.current[activeCategory] = [...(skippedRef.current[activeCategory] ?? []), idx];
    loadQuestion(activeCategory, activeDimension);
  };

  const draft = useDraftExit(!!question && !loading && !submitting && answer.trim() !== '');

  const handleKeyDown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      const isScale = question?.questionType === 'scale';
      if (isScale ? scaleValue != null : answer.trim()) handleSubmit();
    }
  };

  let view = 'end';
  if (!hasGaps) view = 'done';
  else if (isListBased) view = activeCategory;
  else if (loading) view = 'loading';
  else if (questionError) view = 'error';
  else if (question) view = question.exhausted ? 'generate' : question.questionId;
  // The keys below keep React from reusing one view's focused group for the next view.
  const viewRef = useSwapFocus(view);

  // Mode 1: No traits and no enrichment - suggest interview
  if (!hasTraits && !hasEnrichment) {
    return (
      <div className="bg-gradient-to-r from-port-accent-2/10 to-port-accent-2/5 border border-port-accent-2/30 rounded-lg p-5">
        <div className="flex items-start gap-3">
          <MessageSquare className="w-5 h-5 text-port-accent-2 mt-0.5 shrink-0" />
          <div className="flex-1">
            <h2 className="text-white font-medium mb-1">Get started with a personality assessment</h2>
            <p className="text-sm text-gray-400 mb-3">
              Paste results from a personality test (Big Five, MBTI, Enneagram) to quickly seed your digital twin profile.
            </p>
            <button
              onClick={() => navigate('/digital-twin/interview')}
              className="px-4 py-2 bg-port-accent-2 text-port-on-accent-2 rounded-lg text-sm hover:bg-port-accent-2/80 flex items-center gap-2"
            >
              Go to Interview
              <ArrowRight size={14} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Mode 3: No gaps - all caught up
  if (!hasGaps) {
    return (
      <div className="bg-port-success/10 border border-port-success/30 rounded-lg p-5">
        <div className="flex items-start gap-3">
          <CheckCircle className="w-5 h-5 text-port-success mt-0.5 shrink-0" />
          <div className="flex-1">
            <h2 className="text-white font-medium mb-1">Your twin is well-defined</h2>
            <p className="text-sm text-port-text mb-3">
              All personality dimensions have strong confidence. Run behavioral tests to validate accuracy.
            </p>
            <button
              ref={viewRef}
              onClick={() => navigate('/digital-twin/test')}
              className="px-4 py-2 bg-port-success text-white rounded-lg text-sm hover:bg-port-success/80 flex items-center gap-2"
            >
              Run Tests
              <ArrowRight size={14} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Mode 2: Gaps exist - inline question or navigate prompt
  const urgency = getUrgencyBadge(activeGap.confidence);
  const dimensionLabel = DIMENSION_LABELS[activeGap.dimension] || activeGap.dimension;

  // List-based category: show navigate prompt instead of inline Q&A
  if (isListBased) {
    const catConfig = ENRICHMENT_CATEGORIES[activeCategory];
    return (
      <div className="bg-gradient-to-r from-yellow-500/10 to-orange-500/10 border border-yellow-500/30 rounded-lg p-5">
        <div className="flex items-start gap-3">
          <Sparkles className="w-5 h-5 text-yellow-400 mt-0.5 shrink-0" />
          <div className="flex-1">
            <div className="flex items-center gap-2 mb-1">
              <h2 className="text-white font-medium">Enrich: {dimensionLabel}</h2>
              <span className={`text-xs px-2 py-0.5 rounded-full ${urgency.cls}`}>{urgency.text}</span>
            </div>
            <p className="text-sm text-gray-400 mb-3">
              Add your {catConfig?.label?.toLowerCase() || 'items'} to strengthen this dimension.
            </p>
            <button
              ref={viewRef}
              onClick={() => navigate(enrichGapPath(activeGap))}
              className="px-4 py-2 bg-yellow-600 text-white rounded-lg text-sm hover:bg-yellow-500 flex items-center gap-2"
            >
              Add {catConfig?.label || 'Items'}
              <ArrowRight size={14} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Q&A-based category: inline question
  return (
    <div className="bg-gradient-to-r from-yellow-500/10 to-orange-500/10 border border-yellow-500/30 rounded-lg p-5">
      <div className="flex items-start gap-3">
        <Sparkles className="w-5 h-5 text-yellow-400 mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <h2 className="text-white font-medium">Quick Enrich: {dimensionLabel}</h2>
            <span className={`text-xs px-2 py-0.5 rounded-full ${urgency.cls}`}>{urgency.text}</span>
          </div>

          {loading ? (
            <div key="loading" ref={viewRef} role="group" aria-label="Next question" className="flex items-center gap-2 text-gray-400 py-4">
              <BrailleSpinner text="Loading question..." />
            </div>
          ) : questionError ? (
            <div key="error" ref={viewRef} role="group" aria-label="Next question">
              <ListLoadError
                what="the next question"
                error={questionError.error}
                onRetry={() => loadQuestion(questionError.category, activeDimension, { generate: questionError.generate })}
                className="my-2"
              />
            </div>
          ) : question?.exhausted ? (
            <div key="generate" className="flex flex-wrap items-center justify-between gap-2 py-2">
              <button
                ref={viewRef}
                type="button"
                onClick={() => loadQuestion(activeCategory, activeDimension, { generate: true })}
                className="port-btn port-btn-primary min-h-[44px] flex gap-1.5"
              >
                <Sparkles size={14} />
                Generate a follow-up question{providerName ? ` with ${providerName}` : ''}
              </button>
              <button
                type="button"
                onClick={() => navigate(enrichGapPath(activeGap))}
                className="text-xs text-port-accent hover:text-white"
              >
                Full enrichment →
              </button>
            </div>
          ) : question ? (
            <Fragment key={question.questionId}>
              <p id={questionId} className="text-sm text-gray-300 mb-3">{question.question}</p>
              {question.questionType === 'scale' ? (
                <div className="mb-2">
                  <ScaleInput
                    ref={viewRef}
                    groupLabel={question.question}
                    labels={question.labels}
                    value={scaleValue}
                    onChange={setScaleValue}
                    disabled={submitting}
                  />
                </div>
              ) : (
                <textarea
                  ref={viewRef}
                  aria-label="Your answer"
                  aria-describedby={questionId}
                  readOnly={submitting}
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  onKeyDown={handleKeyDown}
                  placeholder="Type your answer..."
                  rows={3}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm resize-none focus:outline-hidden focus:border-port-accent mb-2"
                />
              )}
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleSubmit}
                    disabled={submitting || (question.questionType === 'scale' ? scaleValue == null : !answer.trim())}
                    className="port-btn port-btn-primary flex gap-1.5"
                  >
                    {submitting ? <BrailleSpinner /> : <Send size={14} />}
                    Submit
                  </button>
                  <button
                    onClick={() => draft.leave(handleSkip)}
                    disabled={submitting}
                    className="px-3 py-1.5 text-gray-400 hover:text-white text-sm flex items-center gap-1.5 disabled:opacity-50"
                  >
                    <SkipForward size={14} />
                    Skip
                  </button>
                </div>
                <button
                  onClick={() => navigate(enrichGapPath(activeGap))}
                  className="text-xs text-port-accent hover:text-white"
                >
                  Full enrichment →
                </button>
              </div>
              <UnsavedChangesConfirm guard={draft.exit} question="Discard the answer you typed?" label="Discard the typed answer" onDiscard={draft.discard} className="mt-3" variant="box" />
              {question.questionType !== 'scale' && (
                <div className="text-xs text-gray-600 mt-1">{modKey}+Enter to submit</div>
              )}
            </Fragment>
          ) : (
            <div key="end" ref={viewRef} role="group" aria-label="No more questions">
              <p className="text-sm text-gray-400 mb-3">
                All enrichment questions answered. Copy this prompt into ChatGPT or Claude to dig deeper into <span className="text-white font-medium">{dimensionLabel}</span>:
              </p>
              <div className="relative">
                <pre className="text-xs text-gray-300 bg-port-bg border border-port-border rounded-lg p-3 pr-10 whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
                  {buildContinuationPrompt(activeGap.dimension, activeGap)}
                </pre>
                <button
                  onClick={() => copyPrompt(buildContinuationPrompt(activeGap.dimension, activeGap))}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute top-2 right-2 p-1.5 text-gray-400 hover:text-white bg-port-bg rounded"
                  title="Copy prompt" aria-label="Copy prompt"
                >
                  {copied ? <Check size={14} className="text-port-success" /> : <Copy size={14} />}
                </button>
                <InlineStatus icon={null} className="sr-only">{copied ? 'Copied to clipboard' : ''}</InlineStatus>
              </div>
              <p className="text-xs text-gray-500 mt-2">
                Paste the AI's summary back via{' '}
                <button
                  onClick={() => navigate('/digital-twin/interview')}
                  className="text-port-accent hover:text-white"
                >
                  Interview Import
                </button>
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect, useCallback, useId, useMemo, useRef } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import {Sparkles,
  ChevronRight,
  Check,
  Send,
  SkipForward,
  ArrowLeft,
  FileText,
  PenTool,
  Eye} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import SuggestedDocuments, { SuggestedDocumentsExit } from '../SuggestedDocuments';
import {
  getDigitalTwinEnrichProgress,
  analyzeWritingSamples,
  getDigitalTwinEnrichQuestion,
  submitDigitalTwinEnrichAnswer,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import ListLoadError from '../../ui/ListLoadError';
import useProviderList from '../../../hooks/useProviderList';
import useDraftExit from '../../../hooks/useDraftExit.js';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import TwinProviderPicker from '../TwinProviderPicker.jsx';
import RunAgainAlert from '../RunAgainAlert';
import { startingSelection } from '../../../lib/providers/providerModels.js';

import { DIMENSION_LABELS, ENRICHMENT_CATEGORIES, iconBadgeClasses } from '../constants';
import ListEnrichment from '../ListEnrichment';
import ScaleInput from '../ScaleInput';
import TwinContextChip from '../TwinContextChip';
import { formatCount, formatDateNumeric } from '../../../lib/formatters';

// Writing-analysis values are raw model output, and React throws on an object child:
// keep non-empty texts and finite numbers, alone or in a list, and drop the rest.
const printableItems = (value) => (Array.isArray(value) ? value : [value]).filter((item) => (
  typeof item === 'string' ? item.trim() !== '' : Number.isFinite(item)
));
const printableText = (value) => printableItems(value).join(', ');

// A number takes the unit, also when the model wrote it as text; other text is shown as written.
const withUnit = (value, unit) => {
  const text = printableText(value);
  return text && Number.isFinite(Number(text)) ? `${text}${unit}` : text;
};

function WritingAnalysisFields({ analysis }) {
  const stats = [
    { label: 'Formality', text: printableText(analysis.formality), className: 'capitalize' },
    { label: 'Directness', text: withUnit(analysis.directness, '/10') },
    { label: 'Warmth', text: withUnit(analysis.warmth, '/10') },
    { label: 'Humor', text: printableText(analysis.humor), className: 'capitalize' },
    { label: 'Avg sentence', text: withUnit(analysis.avgSentenceLength, ' words') },
  ].filter(({ text }) => text);
  const passages = [
    { label: 'Vocabulary', text: printableText(analysis.vocabulary) },
    { label: 'Structure', text: printableText(analysis.structure) },
    { label: 'Punctuation habits', text: printableText(analysis.punctuationHabits) },
    { label: 'Overall Voice', text: printableText(analysis.overallVoice) },
  ].filter(({ text }) => text);
  const markers = printableItems(analysis.distinctiveMarkers);

  return (
    <>
      {stats.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
          {stats.map(({ label, text, className = '' }) => (
            <div key={label} className="p-3 bg-port-bg rounded-lg">
              <div className="text-xs text-gray-500">{label}</div>
              <div className={`text-white ${className}`}>{text}</div>
            </div>
          ))}
        </div>
      )}
      {passages.map(({ label, text }) => (
        <div key={label} className="p-3 bg-port-bg rounded-lg">
          <div className="text-xs text-gray-500 mb-1">{label}</div>
          <div className="text-white text-sm">{text}</div>
        </div>
      ))}
      {markers.length > 0 && (
        <div className="p-3 bg-port-bg rounded-lg">
          <div className="text-xs text-gray-500 mb-1">Distinctive markers</div>
          <div className="flex flex-wrap gap-1.5">
            {markers.map((marker, i) => (
              <span key={i} className="text-xs px-2 py-0.5 rounded-full bg-port-border/60 text-gray-300">{marker}</span>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

export default function EnrichTab({ onRefresh }) {
  const questionId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const [progress, setProgress] = useState(null);
  // A failed progress read must not render as "0/10 categories complete".
  const [progressError, setProgressError] = useState(null);
  const [loading, setLoading] = useState(true);
  // Only the newest progress read may apply.
  const progressRequestRef = useRef(0);
  // Bumped on every category start/exit, so a submit that outlives its session
  // cannot replace the question of the next one.
  const sessionRef = useRef(0);

  // Active session state
  const [activeCategory, setActiveCategory] = useState(null);
  const [lastCategory, setLastCategory] = useState(null);
  // The trait of the gap this session was opened for: its questions come first and its text answers raise it.
  const [dimension, setDimension] = useState();
  const [currentQuestion, setCurrentQuestion] = useState(null);
  const [answer, setAnswer] = useState('');
  const [scaleValue, setScaleValue] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [loadingQuestion, setLoadingQuestion] = useState(false);
  // A rejected question read is not "all questions answered" (a null answer is).
  const [questionError, setQuestionError] = useState(null);
  // Only the newest question request may apply: a retry or another category
  // started while one is in flight supersedes it.
  const questionRequestRef = useRef(0);
  // Questions skipped since the category was opened. They come back when it is opened again.
  const [skippedIndices, setSkippedIndices] = useState([]);
  // The texts of the skipped follow-up questions, which have no index.
  const skippedTextsRef = useRef();
  // A skipped follow-up question ends the list until the user asks for another one: each is a model call.
  const [followUpSkipped, setFollowUpSkipped] = useState(false);

  // Writing sample analysis.
  // Each entry is { value: string, _key: number } so we have a stable key
  // for React when samples are removed mid-list (key={index} causes
  // mis-association of textarea state on removal).
  const writingSampleKey = useRef(0);
  const mkSample = (value = '') => ({ value, _key: writingSampleKey.current++ });
  const [showWritingAnalysis, setShowWritingAnalysis] = useState(false);
  const [writingSamples, setWritingSamples] = useState(() => [mkSample()]);
  const [removedSample, setRemovedSample] = useState(0);
  const sampleRef = useSwapFocus(writingSamples.length);
  const [analyzingWriting, setAnalyzingWriting] = useState(false);
  const [writingAnalysis, setWritingAnalysis] = useState(null);
  // Asked in every view: an open category hides the document, and leaving there loses it too.
  const writingDraft = useDraftExit(writingAnalysis?.documents.length > 0);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const writingExit = <SuggestedDocumentsExit draft={writingDraft} />;
  const [writingError, setWritingError] = useState(null);
  const analyzeRef = useSwapFocus(Boolean(writingError));
  const providerList = useProviderList();
  const providers = useMemo(() => providerList.items.filter(p => p.enabled), [providerList.items]);
  // Until the user picks one, default to the first enabled provider.
  const [pickedProvider, setSelectedProvider] = useState(null);
  const selectedProvider = pickedProvider ?? startingSelection(providers);

  // `background` refreshes progress in place, keeping the current view mounted.
  const loadData = useCallback(async ({ background = false } = {}) => {
    const requestId = ++progressRequestRef.current;
    if (!background) setLoading(true);
    const result = await getDigitalTwinEnrichProgress({ silent: true })
      .then((data) => ({ data, error: null }), (error) => ({ data: null, error }));
    if (requestId !== progressRequestRef.current) return;
    setProgress(result.data);
    setProgressError(result.error ? (result.error instanceof Error ? result.error : new Error('Request failed')) : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const addWritingSample = () => {
    setWritingSamples([...writingSamples, mkSample()]);
  };

  const updateWritingSample = (index, value) => {
    const updated = [...writingSamples];
    updated[index] = { ...updated[index], value };
    setWritingSamples(updated);
  };

  const removeWritingSample = (index) => {
    if (writingSamples.length > 1) {
      setRemovedSample(index);
      setWritingSamples(writingSamples.filter((_, i) => i !== index));
    }
  };

  const analyzeWriting = async () => {
    const validSamples = writingSamples.map(s => s.value).filter(s => s.trim().length >= 50);
    if (validSamples.length === 0) {
      toast.error('Add at least one writing sample (50+ characters)');
      return;
    }
    if (!selectedProvider) {
      toast.error('Select a provider first');
      return;
    }

    setAnalyzingWriting(true);
    setWritingError(null);
    const result = await analyzeWritingSamples(
      validSamples,
      selectedProvider.providerId,
      selectedProvider.model,
      { silent: true }
    ).catch(e => ({ error: e.message }));

    if (result.error) {
      setWritingError(result.error);
    } else {
      setWritingAnalysis({
        analysis: result.analysis,
        documents: result.suggestedContent
          ? [{ filename: 'WRITING_STYLE.md', title: 'Writing Style', category: 'core', content: result.suggestedContent }]
          : [],
      });
      toast.success('Writing analysis complete');
    }
    setAnalyzingWriting(false);
  };

  const updateWritingDocuments = (update) => {
    setWritingAnalysis((current) => ({ ...current, documents: update(current.documents) }));
    onRefresh?.();
  };

  const loadQuestion = useCallback(async (categoryId, skipList = [], gapDimension) => {
    const requestId = ++questionRequestRef.current;
    setLoadingQuestion(true);
    setQuestionError(null);
    setFollowUpSkipped(false);
    const result = await getDigitalTwinEnrichQuestion(categoryId, undefined, undefined, skipList.length ? skipList : undefined, { silent: true, dimension: gapDimension, skippedQuestions: skippedTextsRef.current })
      .then((question) => ({ question, error: null }), (error) => ({ question: null, error }));
    if (requestId !== questionRequestRef.current) return;
    setCurrentQuestion(result.question);
    if (result.error) {
      setQuestionError({ error: result.error instanceof Error ? result.error : new Error('Request failed'), categoryId, skipList, gapDimension });
    } else {
      setAnswer('');
      setScaleValue(null);
    }
    setLoadingQuestion(false);
  }, []);

  const startCategory = useCallback(async (categoryId, gapDimension) => {
    const config = ENRICHMENT_CATEGORIES[categoryId];
    sessionRef.current += 1;
    setSkippedIndices([]);
    skippedTextsRef.current = undefined;
    setActiveCategory(categoryId);
    setLastCategory(categoryId);
    setDimension(gapDimension);
    // Only load question for non-list-based categories
    if (!config?.listBased) {
      await loadQuestion(categoryId, [], gapDimension);
    }
  }, [loadQuestion]);

  // Auto-select category from query param
  useEffect(() => {
    const categoryParam = searchParams.get('category');
    if (categoryParam && ENRICHMENT_CATEGORIES[categoryParam] && !loading) {
      const dimensionParam = searchParams.get('dimension');
      startCategory(categoryParam, Object.hasOwn(DIMENSION_LABELS, dimensionParam) ? dimensionParam : undefined);
      // Clear the param so back navigation works cleanly
      setSearchParams({}, { replace: true });
    }
  }, [loading, searchParams, setSearchParams, startCategory]);

  const submitAnswer = async () => {
    const isScale = currentQuestion?.questionType === 'scale';

    if (isScale && scaleValue == null) {
      toast.error('Please select a rating');
      return;
    }
    if (!isScale && !answer.trim()) {
      toast.error('Please provide an answer');
      return;
    }

    setSubmitting(true);
    const session = sessionRef.current;

    const payload = {
      questionId: currentQuestion.questionId,
      category: activeCategory,
      question: currentQuestion.question
    };

    if (isScale) {
      payload.questionType = 'scale';
      payload.scaleValue = scaleValue;
      payload.scaleQuestionId = currentQuestion.scaleQuestionId;
    } else {
      payload.questionType = 'text';
      payload.answer = answer.trim();
      if (dimension) payload.dimension = dimension;
    }

    const result = await submitDigitalTwinEnrichAnswer(payload).catch(() => null);
    if (!result) {
      setSubmitting(false);
      return;
    }

    toast.success(isScale ? 'Rating saved' : 'Answer saved');
    await loadData({ background: true });

    // Load next question, unless the user left this session meanwhile
    if (session === sessionRef.current) await loadQuestion(activeCategory, skippedIndices, dimension);
    setSubmitting(false);
    onRefresh?.();
  };

  const skipQuestion = async () => {
    const idx = currentQuestion?.questionType === 'scale' ? -(currentQuestion.scaleIndex + 1) : currentQuestion?.questionIndex;
    // Generated questions have no index.
    if (idx == null) {
      skippedTextsRef.current = [...(skippedTextsRef.current ?? []), currentQuestion.question];
      setCurrentQuestion(null);
      setFollowUpSkipped(true);
      return;
    }
    const nextSkipped = [...skippedIndices, idx];
    setSkippedIndices(nextSkipped);
    await loadQuestion(activeCategory, nextSkipped, dimension);
  };

  const typed = !!activeCategory && !!currentQuestion && !submitting && answer.trim() !== '';
  const draft = useDraftExit(typed);

  const exitCategory = () => {
    sessionRef.current += 1;
    questionRequestRef.current += 1;
    setLoadingQuestion(false);
    setActiveCategory(null);
    setDimension(undefined);
    setCurrentQuestion(null);
    setQuestionError(null);
    setAnswer('');
    setScaleValue(null);
  };

  const showQuestionSpinner = loadingQuestion && !(currentQuestion && submitting);
  let view = 'categories';
  if (activeCategory) {
    if (ENRICHMENT_CATEGORIES[activeCategory].listBased) view = 'list';
    else if (showQuestionSpinner) view = 'loading';
    else view = currentQuestion?.questionId ?? 'end';
  }
  // The keys below keep React from reusing one view's focused group for the next view.
  const viewRef = useSwapFocus(view);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  // List-based enrichment (books, movies, music)
  const activeCategoryConfig = activeCategory ? ENRICHMENT_CATEGORIES[activeCategory] : null;
  if (activeCategory && activeCategoryConfig?.listBased) {
    return (
      <div key="list" ref={viewRef} role="group" aria-label={activeCategoryConfig.label}>
        {writingExit}
        <ListEnrichment
          categoryId={activeCategory}
          onBack={exitCategory}
          onRefresh={() => {
            loadData({ background: true });
            onRefresh?.();
          }}
          providers={providers}
          providersError={providerList.state === 'error' ? providerList.error : null}
          onRetryProviders={providerList.retry}
          selectedProvider={selectedProvider}
          setSelectedProvider={setSelectedProvider}
        />
      </div>
    );
  }

  // First question (or a retry) still loading: stay in the session rather than
  // falling back to the category grid, where another click would race this one.
  if (activeCategory && !currentQuestion && loadingQuestion) {
    return (
      <div key="loading" ref={viewRef} role="group" aria-label="Next question" className="flex items-center justify-center h-64">
        {writingExit}
        <BrailleSpinner text="Loading question" />
      </div>
    );
  }

  // All questions exhausted for this category
  if (activeCategory && !currentQuestion && !loadingQuestion) {
    const categoryConfig = ENRICHMENT_CATEGORIES[activeCategory];
    const Icon = categoryConfig?.icon || Sparkles;
    return (
      <div className="max-w-2xl mx-auto px-1">
        {writingExit}
        <div className="mb-6">
          <button
            onClick={exitCategory}
            className="flex items-center gap-2 text-gray-400 hover:text-white mb-4 py-2 min-h-[44px]"
          >
            <ArrowLeft size={18} />
            Back to categories
          </button>
          <div className="flex items-center gap-3">
            <div className={`p-2.5 rounded-lg ${iconBadgeClasses(categoryConfig?.color || 'blue').bg}`}>
              <Icon className={`w-5 h-5 ${iconBadgeClasses(categoryConfig?.color || 'blue').text}`} />
            </div>
            <h2 className="text-xl font-semibold text-white">{categoryConfig?.label}</h2>
          </div>
        </div>
        {questionError ? (
          <div key="error" ref={viewRef} role="group" aria-label="Next question">
            <ListLoadError
              what="the next question"
              error={questionError.error}
              onRetry={() => loadQuestion(questionError.categoryId, questionError.skipList, questionError.gapDimension)}
            />
          </div>
        ) : followUpSkipped ? (
          <div key="skipped" ref={viewRef} role="group" aria-label="Question skipped" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-port-border bg-port-card p-4">
            <p className="text-port-text">You skipped this question.</p>
            <button
              type="button"
              onClick={() => loadQuestion(activeCategory, skippedIndices, dimension)}
              className="port-btn port-btn-secondary min-h-[44px]"
            >
              Ask another question
            </button>
          </div>
        ) : (
          <div key="end" ref={viewRef} role="group" aria-label="No more questions" className="p-4 bg-port-success/10 border border-port-success/30 rounded-lg">
            <div className="flex items-center gap-3">
              <Check className="w-5 h-5 shrink-0 text-port-success" />
              <span className="text-port-success">
                {skippedIndices.length > 0
                  ? 'No more questions for now. The ones you skipped come back when you open this category again.'
                  : 'All questions for this category have been answered. Great job!'}
              </span>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Q&A-based enrichment session
  if (activeCategory && currentQuestion) {
    const categoryConfig = ENRICHMENT_CATEGORIES[activeCategory];
    const categoryProgress = progress?.categories?.[activeCategory];
    const Icon = categoryConfig?.icon || Sparkles;

    return (
      <div className="max-w-2xl mx-auto px-1">
        {writingExit}
        {/* Header */}
        <div className="mb-6 sm:mb-8">
          <button
            onClick={() => draft.leave(exitCategory)}
            className="flex items-center gap-2 text-gray-400 hover:text-white mb-4 py-2 min-h-[44px]"
          >
            <ArrowLeft size={18} />
            Back to categories
          </button>

          <div className="flex items-center gap-3 sm:gap-4">
            <div className={`p-2.5 sm:p-3 rounded-lg ${iconBadgeClasses(categoryConfig?.color || 'blue').bg} shrink-0`}>
              <Icon className={`w-5 h-5 sm:w-6 sm:h-6 ${iconBadgeClasses(categoryConfig?.color || 'blue').text}`} />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg sm:text-xl font-bold text-white">{categoryConfig?.label}</h2>
              <p className="text-sm sm:text-base text-gray-400 truncate">{categoryConfig?.description}</p>
            </div>
          </div>

          {/* Progress bar */}
          <div className="mt-4">
            <div className="flex items-center justify-between text-sm mb-1">
              <span className="text-gray-400">
                Question {currentQuestion.questionNumber || categoryProgress?.answered + 1 || 1}
                {currentQuestion.totalQuestions && ` of ${currentQuestion.totalQuestions}`}
              </span>
              {!progressError && (
                <span className="text-gray-400">{categoryProgress?.percentage || 0}% complete</span>
              )}
            </div>
            {!progressError && (
              <ProgressBar
                percent={categoryProgress?.percentage || 0}
                label={`${categoryConfig?.label ?? "Category"} enrichment progress`}
                valueText={`${categoryProgress?.percentage || 0}% complete`}
                track="border"
                size="md"
              />
            )}
          </div>
        </div>

        {/* Question */}
        {/* After a submit the form stays mounted while the next question loads. */}
        {showQuestionSpinner ? (
          <div key="loading" ref={viewRef} role="group" aria-label="Next question" className="flex items-center justify-center h-48">
            <BrailleSpinner text="Loading" />
          </div>
        ) : (
          // Remount per question: focus moves on with it (autoFocus in the answer box, else the rating).
          <div key={currentQuestion.questionId} className="bg-port-card rounded-lg border border-port-border p-6">
            <div className="mb-6">
              <span className="text-xs text-gray-500 uppercase tracking-wider">
                {currentQuestion.questionType === 'scale' ? 'Rate This Statement' : currentQuestion.isGenerated ? 'AI Generated Follow-up' : 'Core Question'}
              </span>
              <h3 id={questionId} className="text-xl text-white mt-2">{currentQuestion.question}</h3>
              <div className="mt-2"><TwinContextChip context={currentQuestion.context} /></div>
            </div>

            <div className="mb-6">
              {currentQuestion.questionType === 'scale' ? (
                <ScaleInput
                  ref={viewRef}
                  groupLabel={currentQuestion.question}
                  labels={currentQuestion.labels}
                  value={scaleValue}
                  onChange={setScaleValue}
                  disabled={submitting}
                />
              ) : (
                <>
                  <textarea
                    aria-label="Your answer"
                    aria-describedby={questionId}
                    readOnly={submitting}
                    value={answer}
                    onChange={(e) => setAnswer(e.target.value)}
                    placeholder="Type your answer here..."
                    rows={6}
                    className="w-full px-4 py-3 bg-port-bg border border-port-border rounded-lg text-white resize-none focus:outline-hidden focus:border-port-accent"
                    autoFocus
                  />
                  <div className="text-xs text-gray-500 mt-2">
                    Be as specific as possible. Your answers help create a more accurate digital twin.
                  </div>
                </>
              )}
            </div>

            <div className="flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-between gap-3">
              <button
                onClick={() => draft.leave(skipQuestion)}
                disabled={submitting || loadingQuestion}
                className="flex items-center justify-center gap-2 px-4 py-3 min-h-[44px] text-gray-400 hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <SkipForward size={18} />
                Skip
              </button>

              <button
                onClick={submitAnswer}
                disabled={submitting || (currentQuestion?.questionType === 'scale' ? scaleValue == null : !answer.trim())}
                className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
              >
                {submitting ? (
                  <>
                    <BrailleSpinner />
                    Saving...
                  </>
                ) : (
                  <>
                    <Send size={18} />
                    Submit Answer
                  </>
                )}
              </button>
            </div>
            <UnsavedChangesConfirm guard={draft.exit} question="Discard the answer you typed?" label="Discard the typed answer" onDiscard={draft.discard} className="mt-4" variant="box" />
          </div>
        )}

        {/* Category completion */}
        {categoryProgress?.completed && (
          <div className="mt-6 p-4 bg-port-success/10 border border-port-success/30 rounded-lg">
            <div className="flex items-center gap-3">
              <Check className="w-5 h-5 text-port-success" />
              <span className="text-port-success">
                This category is complete! Continue answering to add more depth.
              </span>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Category selection view
  return (
    <div className="space-y-6">
      {writingExit}
      {progressError && (
        <ListLoadError what="enrichment progress" error={progressError} onRetry={loadData} />
      )}

      {/* Overall Progress */}
      {!progressError && (
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-white">Enrichment Progress</h2>
          <span className="text-gray-400">
            {progress?.completedCount || 0}/{progress?.totalCategories || 10} categories complete
          </span>
        </div>

        <ProgressBar
          percent={((progress?.completedCount || 0) / (progress?.totalCategories || 10)) * 100}
          label="Enrichment progress"
          valueText={`${progress?.completedCount || 0} of ${progress?.totalCategories || 10} categories complete`}
          tone="warning"
          track="border"
          size="md"
        />

        {progress?.lastSession && (
          <p className="text-sm text-gray-500 mt-3">
            Last session: {formatDateNumeric(progress.lastSession)}
          </p>
        )}
      </div>
      )}

      {/* Category Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
        {Object.entries(ENRICHMENT_CATEGORIES).map(([key, config]) => {
          const catProgress = progress?.categories?.[key];
          const isComplete = catProgress?.completed;
          const Icon = config.icon;

          return (
            // The card is a div so its heading and progressbar keep their roles; the title
            // button's ::after overlay stretches the click target over the whole card.
            <div
              key={key}
              className={`relative p-4 min-h-[120px] bg-port-card rounded-lg border transition-all text-left hover:border-port-accent has-[button:focus-visible]:ring-2 has-[button:focus-visible]:ring-port-accent ${
                isComplete ? 'border-port-success/30' : 'border-port-border'
              }`}
            >
              <div className="flex items-start justify-between mb-3">
                <div className={`p-2 rounded-lg ${iconBadgeClasses(config.color).bg}`}>
                  <Icon className={`w-5 h-5 ${iconBadgeClasses(config.color).text}`} />
                </div>
                {isComplete ? (
                  <span className="flex items-center gap-1 text-xs font-medium text-port-success">
                    <Check className="w-4 h-4" />
                    Complete
                  </span>
                ) : (
                  <ChevronRight className="w-5 h-5 text-gray-500" />
                )}
              </div>

              <h3 className="font-semibold text-white mb-1">
                <button
                  ref={key === lastCategory ? viewRef : undefined}
                  type="button"
                  onClick={() => startCategory(key)}
                  className="text-left focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-lg"
                >
                  {config.label}
                </button>
              </h3>
              <p className="text-sm text-gray-400 mb-3 line-clamp-2">{config.description}</p>

              {!progressError && (
                <>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-gray-500">
                      {catProgress?.answered || 0} {catProgress?.listBased ? 'items added' : 'questions answered'}
                    </span>
                    <span className={isComplete ? 'text-port-success' : 'text-gray-500'}>
                      {catProgress?.percentage || 0}%
                    </span>
                  </div>

                  {/* Mini progress bar */}
                  <ProgressBar
                    percent={catProgress?.percentage || 0}
                    label={`${config.label} enrichment progress`}
                    valueText={`${catProgress?.percentage || 0}%`}
                    tone={isComplete ? 'success' : 'accent'}
                    track="border"
                    className="mt-2"
                  />
                </>
              )}
            </div>
          );
        })}
      </div>

      {/* Info */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <div className="flex items-start gap-4">
          <Sparkles className="w-6 h-6 text-yellow-400 shrink-0" />
          <div>
            <h3 className="font-medium text-white mb-1">How Enrichment Works</h3>
            <p className="text-sm text-gray-400">
              Answer questions in each category to build a comprehensive profile. After answering
              the core questions (3 per category), AI-generated follow-up questions will help
              capture more nuanced details. Your answers are processed and added to your soul documents.
            </p>
          </div>
        </div>
      </div>

      {/* Writing Sample Analysis */}
      <div className="bg-port-card rounded-lg border border-port-border overflow-hidden">
        {/* The heading wraps the toggle (not the reverse): a heading nested in a
            <button> is invalid content and drops out of heading navigation. */}
        <h3 className="font-normal">
          <button
            type="button"
            onClick={() => setShowWritingAnalysis(!showWritingAnalysis)}
            aria-expanded={showWritingAnalysis}
            aria-controls={showWritingAnalysis ? 'writing-analysis-panel' : undefined}
            className="w-full p-4 flex items-center justify-between hover:bg-port-border/30 transition-colors"
          >
            <span className="flex items-center gap-3">
              <PenTool className="w-6 h-6 text-port-accent" />
              <span className="text-left">
                <span className="block font-medium text-white">Analyze Your Writing</span>
                <span className="block text-sm text-gray-400">Extract communication patterns from your actual writing</span>
              </span>
            </span>
            <ChevronRight className={`w-5 h-5 text-gray-400 transition-transform ${showWritingAnalysis ? 'rotate-90' : ''}`} />
          </button>
        </h3>

        {showWritingAnalysis && (
          <div id="writing-analysis-panel" className="p-4 pt-0 space-y-4">
            <p className="text-sm text-gray-400">
              Paste samples of your writing (emails, messages, documents) to extract your authentic voice patterns.
              The AI will analyze sentence structure, vocabulary, tone, and distinctive markers.
            </p>

            {/* Provider Selection */}
            {providerList.state === 'error' ? (
              <ListLoadError what="AI providers" error={providerList.error} onRetry={providerList.retry} />
            ) : (
              <TwinProviderPicker
                label="Analyze with"
                providers={providers}
                selected={selectedProvider}
                onChange={setSelectedProvider}
              />
            )}

            {/* Writing Samples */}
            <div className="space-y-3">
              {writingSamples.map((sample, index) => (
                <div key={sample._key} className="relative">
                  <textarea
                    ref={index === Math.min(removedSample, writingSamples.length - 1) ? sampleRef : undefined}
                    aria-label={`Writing sample ${index + 1}`}
                    value={sample.value}
                    onChange={(e) => updateWritingSample(index, e.target.value)}
                    placeholder={`Paste writing sample ${index + 1} here (emails, messages, docs)...`}
                    rows={4}
                    className="w-full pl-4 pr-12 py-3 bg-port-bg border border-port-border rounded-lg text-white resize-none focus:outline-hidden focus:border-port-accent"
                  />
                  {writingSamples.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeWritingSample(index)}
                      aria-label={`Remove writing sample ${index + 1}`}
                      className="absolute top-0 right-0 min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-2 text-gray-500 hover:text-red-400"
                    >
                      ×
                    </button>
                  )}
                  <div className="text-xs text-gray-500 mt-1">
                    {formatCount(sample.value.length)} characters {sample.value.length < 50 && sample.value.length > 0 && '(need 50+)'}
                  </div>
                </div>
              ))}
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
              <button
                onClick={addWritingSample}
                className="px-4 py-3 min-h-[44px] text-sm text-port-accent hover:text-white border border-port-accent/30 rounded-lg hover:border-port-accent"
              >
                + Add Another Sample
              </button>

              <button
                ref={analyzeRef}
                onClick={writingAnalysis?.documents.length > 0 ? () => requestDelete('document') : analyzeWriting}
                disabled={analyzingWriting}
                className="port-btn port-btn-primary min-h-[44px] flex gap-2 py-3"
              >
                {analyzingWriting ? (
                  <>
                    <BrailleSpinner />
                    Analyzing...
                  </>
                ) : (
                  <>
                    <Eye className="w-4 h-4" />
                    Analyze Writing
                  </>
                )}
              </button>
            </div>

            {isConfirming('document') && writingAnalysis?.documents.length > 0 && (
              <InlineConfirmRow
                tone="warning"
                question="Replace the document below? You did not save it."
                confirmText="Replace it"
                cancelText="Keep it"
                onConfirm={() => confirmDelete(analyzeWriting)}
                onCancel={cancelDelete}
              />
            )}

            {writingError && (
              <RunAgainAlert onRun={analyzeWriting}>
                {writingError}{writingAnalysis ? ' Below is the previous analysis.' : ''}
              </RunAgainAlert>
            )}

            {/* Analysis Results */}
            {writingAnalysis && (
              <div className="mt-4 pt-4 border-t border-port-border space-y-4">
                <h4 className="font-medium text-white flex items-center gap-2">
                  <FileText className="w-4 h-4" />
                  Analysis Results
                </h4>

                {writingAnalysis.analysis && <WritingAnalysisFields analysis={writingAnalysis.analysis} />}

                <SuggestedDocuments
                  source="writing"
                  documents={writingAnalysis.documents}
                  onChange={updateWritingDocuments}
                />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

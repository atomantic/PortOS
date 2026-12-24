import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import BrailleSpinner from '../../BrailleSpinner';
import {
  getTasteProfile,
  getTasteNextQuestion,
  skipTasteFollowUp,
  submitTasteAnswer,
  getPersonalizedTasteQuestion,
  getTasteSectionResponses,
  resetTasteSection,
  generateTasteSummary,
} from '../../../services/apiDigitalTwin.js';
import socket from '../../../services/socket';
import toast from '../../ui/Toast';
import useProviderList from '../../../hooks/useProviderList';
import useDraftExit from '../../../hooks/useDraftExit.js';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { startingSelection } from '../../../lib/providers/providerModels.js';
import { isApiProvider } from '../../../lib/providers/providerTypes';
import TasteOverview from './TasteOverview';
import TasteQuestionSession from './TasteQuestionSession';
import TasteReviewView from './TasteReviewView';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../../server/lib/navManifest.js';

const NO_API_PROVIDER_TOAST = `No API provider configured — open ${PROVIDERS_PAGE_BREADCRUMB} to add one (e.g. LM Studio, OpenAI).`;

// "Go deeper" came back with no question. Each `reason` names the precondition that
// was actually missing, so only a genuine lack of identity context points the user at
// their documents (#2733) — the other reasons aren't about documents at all.
const NO_QUESTION_TOAST = {
  'no-context': 'No personalized question available — try completing more identity documents',
  'no-provider': NO_API_PROVIDER_TOAST,
  'unknown-section': 'This section doesn\'t support personalized questions.'
};
const NO_QUESTION_FALLBACK_TOAST = 'No personalized question available right now.';

export const noQuestionToast = (reason) => NO_QUESTION_TOAST[reason] || NO_QUESTION_FALLBACK_TOAST;

/**
 * Whether "Go deeper" must report a failed request itself.
 *
 * A provider failure (502 `AI_PROVIDER_ERROR`) is already announced by the `ai:status`
 * error toast with the provider's real reason, so that toast is the single voice for it —
 * the server also marks it warning-severity so the global `error:notified` channel stays
 * quiet. Everything else — validation, 500, network drop — has no other reporter (the
 * request is sent `{ silent: true }`), so this component is its single voice.
 *
 * `statusChannelLive` is what keeps "someone else is reporting this" from collapsing into
 * "nobody is". `ai:status` is an unbuffered Socket.IO event: with the socket down, HTTP
 * still delivers the 502 but the toast never arrives, so deferring would fail the click
 * in total silence. Deferring only while the channel is live keeps exactly one layer
 * speaking in both states (#2733, #2669).
 */
export const shouldReportGoDeeperError = (err, statusChannelLive) =>
  err?.code !== 'AI_PROVIDER_ERROR' || !statusChannelLive;

export default function TasteTab({ onRefresh }) {
  const [profile, setProfile] = useState(null);
  const [profileError, setProfileError] = useState(null);
  const [loading, setLoading] = useState(true);
  // Failed read for the next question; rendered as a retryable error, not the completion banner.
  const [questionError, setQuestionError] = useState(null);

  // Active session state
  const [activeSection, setActiveSection] = useState(null);
  const [currentQuestion, setCurrentQuestion] = useState(null);
  const [answer, setAnswer] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [loadingQuestion, setLoadingQuestion] = useState(false);
  // Leaving a session invalidates every in-flight change to its displayed question.
  const questionRequestRef = useRef(0);

  // Summary generation
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const providersResource = useProviderList();
  // Taste summaries / personalized questions need a chat-completions endpoint —
  // CLI providers (Claude Code, Codex, Antigravity CLI) can't run them. Filter the
  // picker so the user can't accidentally select an incompatible default.
  const providers = useMemo(
    () => providersResource.items.filter(p => p.enabled && isApiProvider(p)),
    [providersResource.items]
  );
  const [selectedProvider, setSelectedProvider] = useState(null);

  // Review mode
  const [reviewSection, setReviewSection] = useState(null);
  // Section id awaiting reset confirmation; cleared whenever the review view changes.
  const [confirmingReset, setConfirmingReset] = useState(null);
  const [resetting, setResetting] = useState(false);
  const [reviewResponses, setReviewResponses] = useState([]);
  const [loadingReview, setLoadingReview] = useState(false);
  const [reviewError, setReviewError] = useState(null);
  // Newest review request wins: a late answer for a section the user already left is dropped.
  const reviewRequestRef = useRef(0);

  // Personalized question state
  const [loadingPersonalized, setLoadingPersonalized] = useState(false);

  // Expanded summaries
  const [expandedSummary, setExpandedSummary] = useState(null);

  // The section whose card gets focus back on the overview.
  const [lastSection, setLastSection] = useState(null);
  // A closed review goes back to its Review button, or where there is none to the view's own target.
  const reviewButtonRef = useSwapFocus(!!reviewSection);
  let view = 'overview';
  if (reviewSection) view = `review ${loadingReview}`;
  else if (activeSection) view = loadingQuestion || loadingPersonalized ? 'loading' : currentQuestion?.questionId ?? 'done';
  const viewRef = useSwapFocus(view);

  // The answers in the review, or the entries of the taste memory, whose open editor holds changed text.
  const [changedTexts, setChangedTexts] = useState([]);
  const handleTextChanged = useCallback((textId, changed) => {
    setChangedTexts(prev => changed ? [...prev, textId] : prev.filter(id => id !== textId));
  }, []);

  const draft = useDraftExit(changedTexts.length > 0 || (!!activeSection && !submitting && answer.trim() !== ''));

  const loadProfile = useCallback(async () => {
    setProfileError(null);
    try {
      setProfile(await getTasteProfile({ silent: true }));
    } catch (err) {
      // Keep a failed read distinct from an empty profile: the grid and progress
      // header must not render "0/7 sections complete" for a request that never answered.
      setProfileError(err);
    }
    setLoading(false);
  }, []);

  // Seed the default model once the provider list is read; a later re-read never
  // overrides a choice the user already made.
  useEffect(() => {
    setSelectedProvider(prev => prev ?? startingSelection(providers));
  }, [providers]);

  useEffect(() => {
    loadProfile();
  }, [loadProfile]);

  const startSection = async (sectionId) => {
    const request = ++questionRequestRef.current;
    setLastSection(sectionId);
    setActiveSection(sectionId);
    setCurrentQuestion(null);
    setAnswer('');
    setLoadingQuestion(true);
    setQuestionError(null);
    try {
      const question = await getTasteNextQuestion(sectionId, { silent: true });
      if (questionRequestRef.current === request) setCurrentQuestion(question);
    } catch (err) {
      if (questionRequestRef.current === request) setQuestionError(err);
    } finally {
      if (questionRequestRef.current === request) setLoadingQuestion(false);
    }
  };

  const submitAnswer = async () => {
    if (!answer.trim() || !currentQuestion || submitting) return;

    const request = ++questionRequestRef.current;
    setSubmitting(true);
    const meta = currentQuestion.isPersonalized ? {
      source: 'personalized',
      generatedQuestion: currentQuestion.text,
      identityContextUsed: currentQuestion.identityContextUsed
    } : {};
    const result = await submitTasteAnswer(
      activeSection,
      currentQuestion.questionId,
      answer.trim(),
      meta
    ).catch(() => null);

    if (!result) {
      if (questionRequestRef.current === request) setSubmitting(false);
      return;
    }

    toast.success('Response saved');
    if (questionRequestRef.current === request) {
      setAnswer('');
      setCurrentQuestion(currentQuestion.isPersonalized ? null : (result.nextQuestion ?? null));
    }
    await loadProfile();
    if (questionRequestRef.current === request) setSubmitting(false);
    onRefresh?.();
  };

  const skipQuestion = async () => {
    if (!currentQuestion?.isFollowUp || currentQuestion.isPersonalized || loadingQuestion || submitting) return;

    const request = ++questionRequestRef.current;
    setLoadingQuestion(true);
    try {
      const { nextQuestion } = await skipTasteFollowUp(activeSection, currentQuestion.questionId, { silent: true });
      if (questionRequestRef.current === request) {
        setCurrentQuestion(nextQuestion);
        setAnswer('');
      }
    } catch (err) {
      if (questionRequestRef.current === request) {
        toast.error(err?.message ? `Failed to skip question: ${err.message}` : 'Failed to skip question');
      }
      return;
    } finally {
      if (questionRequestRef.current === request) setLoadingQuestion(false);
    }
    await loadProfile();
    onRefresh?.();
  };

  const handleGoDeeper = async () => {
    if (!selectedProvider) {
      toast.error(NO_API_PROVIDER_TOAST);
      return;
    }

    const request = ++questionRequestRef.current;
    setLoadingPersonalized(true);
    try {
      const { question, reason } = await getPersonalizedTasteQuestion(
        activeSection,
        selectedProvider.providerId,
        selectedProvider.model,
        { silent: true }
      );
      if (questionRequestRef.current !== request) return;
      if (!question) {
        toast(noQuestionToast(reason), { icon: '⚠️' });
        return;
      }
      setCurrentQuestion(question);
      setAnswer('');
    } catch (err) {
      // ai:status may already report a provider failure. Check the socket when
      // the HTTP request fails so a disconnected socket never silences the error.
      if (questionRequestRef.current === request && shouldReportGoDeeperError(err, socket.connected)) {
        toast.error(err?.message || 'Failed to generate a personalized question');
      }
    } finally {
      if (questionRequestRef.current === request) setLoadingPersonalized(false);
    }
  };

  const exitSection = () => {
    questionRequestRef.current += 1;
    setActiveSection(null);
    setCurrentQuestion(null);
    setQuestionError(null);
    setAnswer('');
    setLoadingQuestion(false);
    setLoadingPersonalized(false);
    setSubmitting(false);
  };

  const exitReview = () => {
    reviewRequestRef.current += 1;
    setReviewSection(null);
    setReviewResponses([]);
    setLoadingReview(false);
    setReviewError(null);
    setConfirmingReset(null);
  };

  const handleReviewSection = async (sectionId) => {
    const request = ++reviewRequestRef.current;
    setConfirmingReset(null);
    setReviewSection(sectionId);
    setLastSection(sectionId);
    setLoadingReview(true);
    setReviewError(null);
    setReviewResponses([]);
    const outcome = await getTasteSectionResponses(sectionId, { silent: true })
      .then(data => ({ responses: Array.isArray(data) ? data : [], error: null }))
      .catch(err => ({ responses: [], error: err instanceof Error ? err : new Error('Request failed') }));
    if (reviewRequestRef.current !== request) return;
    setReviewResponses(outcome.responses);
    setReviewError(outcome.error);
    setLoadingReview(false);
  };

  // Rejects with the server's message, which the editor shows beside the typed text.
  const saveReviewAnswer = async (questionId, text) => {
    const request = reviewRequestRef.current;
    const session = questionRequestRef.current;
    const { nextQuestion } = await submitTasteAnswer(reviewSection, questionId, text, {}, { silent: true });
    toast.success('Response saved');
    if (reviewRequestRef.current === request) {
      setReviewResponses(prev => prev.map(r => r.questionId === questionId ? { ...r, answer: text } : r));
    }
    // A correction can open a follow-up in the session that Back returns to.
    if (reviewSection === activeSection && questionRequestRef.current === session) setCurrentQuestion(nextQuestion ?? null);
    await loadProfile();
    onRefresh?.();
  };

  const handleResetSection = async (sectionId) => {
    // request() owns the failure toast; bail before the success toast so a
    // failed reset doesn't report "Section reset" on top of that error.
    if (resetting) return;
    const request = reviewRequestRef.current;
    setResetting(true);
    const ok = await resetTasteSection(sectionId).then(() => true).catch(() => false);
    setResetting(false);
    if (reviewRequestRef.current === request) setConfirmingReset(null);
    if (!ok) return;
    toast.success('Section reset');
    await loadProfile();
    if (reviewRequestRef.current === request) exitReview();
    onRefresh?.();
  };

  const handleGenerateSummary = async (sectionId) => {
    if (!selectedProvider) {
      toast.error(NO_API_PROVIDER_TOAST);
      return;
    }
    setGeneratingSummary(true);
    // apiCore.request already shows a toast on non-OK responses, so swallow
    // the rejection here instead of re-toasting the same error.
    const result = await generateTasteSummary(
      selectedProvider.providerId,
      selectedProvider.model,
      sectionId
    ).catch(() => null);

    if (result) {
      toast.success('Summary generated');
      await loadProfile();
    }
    setGeneratingSummary(false);
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  // A review keeps the typed answer, so leaving the tab from there asks too.
  const exitConfirm = <UnsavedChangesConfirm guard={draft.exit} question="Discard the answer you typed?" label="Discard the typed answer" onDiscard={draft.discard} className="mt-4" variant="box" />;

  const memoryExitConfirm = <UnsavedChangesConfirm guard={draft.exit} question="Discard the text you typed?" label="Discard the typed text" onDiscard={draft.discard} className="mt-4" variant="box" />;

  if (reviewSection) {
    const section = profile?.sections?.find(s => s.id === reviewSection);
    return (
      <TasteReviewView
        ref={viewRef}
        exitConfirm={exitConfirm}
        section={section}
        reviewResponses={reviewResponses}
        loadingReview={loadingReview}
        reviewError={reviewError}
        // A typed answer to the session's question is still there after Back; an open edit is not.
        onBack={() => changedTexts.length > 0 ? draft.leave(exitReview) : exitReview()}
        onSaveAnswer={saveReviewAnswer}
        onAnswerChanged={handleTextChanged}
        onRetry={() => handleReviewSection(reviewSection)}
        providersResource={providersResource}
        selectedProvider={selectedProvider}
        generatingSummary={generatingSummary}
        onGenerateSummary={() => handleGenerateSummary(reviewSection)}
        resetting={resetting}
        confirmingReset={confirmingReset === reviewSection}
        onRequestReset={() => setConfirmingReset(reviewSection)}
        onConfirmReset={() => handleResetSection(reviewSection)}
        onCancelReset={() => setConfirmingReset(null)}
      />
    );
  }

  if (activeSection) {
    const section = profile?.sections?.find(s => s.id === activeSection);
    return (
      <TasteQuestionSession
        ref={viewRef}
        reviewButtonRef={reviewButtonRef}
        exitConfirm={exitConfirm}
        section={section}
        currentQuestion={currentQuestion}
        answer={answer}
        submitting={submitting}
        loadingQuestion={loadingQuestion}
        questionError={questionError}
        loadingPersonalized={loadingPersonalized}
        providersResource={providersResource}
        selectedProvider={selectedProvider}
        generatingSummary={generatingSummary}
        onBack={() => draft.leave(exitSection)}
        onRetry={() => startSection(activeSection)}
        onReview={() => handleReviewSection(activeSection)}
        onGoDeeper={handleGoDeeper}
        onGenerateSummary={() => handleGenerateSummary(activeSection)}
        onAnswerChange={setAnswer}
        onDoneExploring={() => draft.leave(() => {
          setCurrentQuestion(null);
          setAnswer('');
        })}
        onSkip={() => draft.leave(skipQuestion)}
        onSubmit={submitAnswer}
      />
    );
  }

  return (
    <TasteOverview
      lastSection={lastSection}
      cardRef={viewRef}
      reviewButtonRef={reviewButtonRef}
      profile={profile}
      profileError={profileError}
      providersResource={providersResource}
      providers={providers}
      selectedProvider={selectedProvider}
      expandedSummary={expandedSummary}
      onToggleSummary={(sectionId) => setExpandedSummary(prev => prev === sectionId ? null : sectionId)}
      onRetry={loadProfile}
      onStartSection={(sectionId) => draft.leave(() => startSection(sectionId))}
      onReviewSection={(sectionId) => draft.leave(() => handleReviewSection(sectionId))}
      changedTexts={changedTexts}
      onTextChanged={handleTextChanged}
      onLeave={draft.leave}
      exitConfirm={memoryExitConfirm}
      onProviderChange={setSelectedProvider}
    />
  );
}

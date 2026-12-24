import { useState, useEffect, useCallback, useId } from 'react';
import { useSearchParams } from '../../../lib/router/index.js';
import {BookOpen,
  PenLine,
  Clock,
  ChevronDown,
  ChevronUp,
  Trash2,
  Save,
  Send,
  Settings,
  SkipForward,
  X,
  Sparkles,
  Link2,
  MessageCircle,
  ScrollText,
  HelpCircle,
  Lightbulb,
  Gauge} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import Pill from '../../ui/Pill';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../../hooks/useUnsavedChangesGuard';
import StoryCraftPanel from '../StoryCraftPanel';
import {
  getAutobiographyThemes,
  getAutobiographySuggestions,
  getAutobiographyStories,
  getAutobiographyStats,
  getAutobiographyConfig,
  getAutobiographyPromptById,
  getAutobiographyPrompt,
  saveAutobiographyStory,
  generateAutobiographyFollowUps,
  evaluateAutobiographyStory,
  weaveAutobiographyNarrative,
  updateAutobiographyStory,
  deleteAutobiographyStory,
  updateAutobiographyConfig,
} from '../../../services/apiDigitalTwin.js';
import { copyToClipboard } from '../../../lib/clipboard';
import { countWords } from '../../../lib/textUtils';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import { formatCount, formatDateTime, formatDateNumeric } from '../../../lib/formatters';
import { isValidTimeString } from '../../../lib/timeWindow';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';

// Mirrors the server's reminder default (server/services/autobiography.js
// DEFAULT_CONFIG). The strict HH:MM check comes from the shared, parity-tested
// `isValidTimeString` rather than a private copy of the pattern.
const DEFAULT_REMINDER_TIME = '09:00';
// Matches CUSTOM_PROMPT_ID in server/services/autobiography.js — the promptId a
// story written against the user's own question is saved under.
const CUSTOM_PROMPT_ID = 'custom';

const fetchThemes = () => getAutobiographyThemes({ silent: true });
// Suggestions come from the prompt bank and what's already been written —
// never from the theme filter.
const fetchSuggestions = () => getAutobiographySuggestions({ silent: true });
// A peer sync merges stories and settings; the server announces it with this event.
const SYNC_EVENT = 'digital-twin:changed';
// True when the story was edited after a score or follow-ups were made from it.
// A missing timestamp is unknown, never stale.
const predatesEdit = (story, madeAt) => Date.parse(story.updatedAt) > Date.parse(madeAt);

// The story that `story` goes back to. It keeps the narrative that is woven from the whole chain.
const firstOfChain = (story, stories) => {
  const parent = story.parentStoryId && stories.find(s => s.id === story.parentStoryId);
  return parent ? firstOfChain(parent, stories) : story;
};

// True when a story of the chain was added or edited after the weave. A deleted one takes the narrative with it.
const isNarrativeOutdated = (first, stories) => {
  const { storyIds, wovenAt } = first.wovenNarrative;
  return stories.some(s => (storyIds.includes(s.id) ? predatesEdit(s, wovenAt) : firstOfChain(s, stories) === first));
};

export default function AutobiographyTab({ onRefresh }) {
  const questionId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const selection = pickedSelection(defaultModelSelection(useDefaultModel()));
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [filterTheme, setFilterTheme] = useState(null);
  const fetchStories = useCallback(() => getAutobiographyStories(filterTheme, { silent: true }), [filterTheme]);
  const { items: stories, setItems: setStories, state: storiesState, error: storiesError, retry: retryStories } = useListResource(fetchStories, { retainOnRetry: true });
  const { items: themes, state: themesState, error: themesError, retry: retryThemes } = useListResource(fetchThemes);

  // Writing state
  const [currentPrompt, setCurrentPrompt] = useState(null);
  const [writing, setWriting] = useState(false);
  const [storyContent, setStoryContent] = useState('');
  const [saving, setSaving] = useState(false);
  // A navigation that would wipe a non-empty draft waits here for confirmation.
  const [pendingDiscard, setPendingDiscard] = useState(null); // { run }

  // Story ideas — the same menu the daily prompt notification offers
  const { items: suggestions, state: suggestionsState, error: suggestionsError, retry: refreshSuggestions } = useListResource(fetchSuggestions, { retainOnRetry: true });
  const [ownQuestion, setOwnQuestion] = useState('');

  // Storytelling-craft evaluation, keyed by story id while it runs
  const [evaluatingStoryId, setEvaluatingStoryId] = useState(null);

  // Config state
  const [showConfig, setShowConfig] = useState(false);
  const [config, setConfig] = useState(null);
  const [reminderTimeDraft, setReminderTimeDraft] = useState(DEFAULT_REMINDER_TIME);

  // Edit state
  const [editingStory, setEditingStory] = useState(null);
  const [editContent, setEditContent] = useState('');
  // The text the editor opened with, and the story whose Edit waits for an answer about the typed text of another one.
  const [editOriginal, setEditOriginal] = useState('');
  const [pendingEditId, setPendingEditId] = useState(null);
  const [updatingStoryId, setUpdatingStoryId] = useState(null);
  const [confirmingEditCancel, setConfirmingEditCancel] = useState(false);
  const writingDirty = writing && storyContent.trim().length > 0;
  const editDirty = editingStory !== null && editContent !== editOriginal;
  const leaveGuard = useUnsavedChangesGuard(writingDirty || editDirty);

  // Expanded story
  const [expandedStory, setExpandedStory] = useState(null);

  // Follow-up state
  const [followUps, setFollowUps] = useState(null); // { storyId, prompts[] }
  const [generatingFollowUps, setGeneratingFollowUps] = useState(false);
  const [parentStoryId, setParentStoryId] = useState(null); // when writing a follow-up

  // Woven-narrative state
  const [weavingStoryId, setWeavingStoryId] = useState(null);

  // Where the keyboard goes when the control it is on goes away. After a save the first of two equally near targets
  // gets it: the new follow-up panel, not the list that grew.
  const writeRef = useSwapFocus(writing ? 'writing' : followUps);
  const listRef = useSwapFocus(stories.length);
  const followUpsRef = useSwapFocus(followUps);
  const [lastEditedId, setLastEditedId] = useState(null);
  const editRef = useSwapFocus(editingStory);

  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  // Stats and config are single objects, not lists: a failed read stays `null`
  // (absent), which hides their panels rather than rendering a wrong value.
  const refreshStats = useCallback(async () => {
    const next = await getAutobiographyStats({ silent: true }).catch(() => null);
    // A failed background re-read keeps the counts already on screen.
    if (next) setStats(next);
  }, []);

  const loadMeta = useCallback(async () => {
    const [statsData, configData] = await Promise.all([
      getAutobiographyStats({ silent: true }).catch(() => null),
      getAutobiographyConfig({ silent: true }).catch(() => null)
    ]);
    setStats(statsData);
    setConfig(configData);
    setReminderTimeDraft(configData?.reminder?.time || DEFAULT_REMINDER_TIME);
    setLoading(false);
  }, []);

  useEffect(() => {
    loadMeta();
  }, [loadMeta]);

  // Peer sync merges stories, not the machine-local prompt schedule: re-reading config
  // here could resolve after a settings save and flip the toggles back.
  const handleSynced = useCallback(() => {
    retryStories();
    refreshSuggestions();
    refreshStats();
  }, [retryStories, refreshSuggestions, refreshStats]);
  useSocketEvent(SYNC_EVENT, handleSynced, { reconcile: handleSynced });

  // Auto-load prompt from URL param (when arriving from notification)
  useEffect(() => {
    const promptParam = searchParams.get('prompt');
    if (promptParam && !loading) {
      loadPromptById(promptParam);
      setSearchParams({}, { replace: true });
    }
  }, [loading, searchParams, setSearchParams]);

  // The one place a writing session starts. Every entry point below just
  // produces the question to answer and hands it here, so per-session state
  // can't drift between them — which it already had: two of the five reset
  // `parentStoryId` and the other two didn't, leaving a fresh bank prompt
  // saved as a follow-up of whatever was last open.
  // Runs `run` now, or after the user confirms when it would silently drop a
  // non-empty prose draft.
  const guardDraft = (run) => {
    if (writingDirty) setPendingDiscard({ run });
    else run();
  };

  // Leaving the tab (Twin tab switch, sidebar, reload) must not drop either draft silently.
  const discardAndLeave = () => {
    closeWriting();
    setEditingStory(null);
    setEditContent('');
    setConfirmingEditCancel(false);
    leaveGuard.proceed();
  };

  const closeWriting = () => {
    setPendingDiscard(null);
    setWriting(false);
    setCurrentPrompt(null);
    setStoryContent('');
    setParentStoryId(null);
  };

  const beginWriting = (prompt, { parentStoryId: parent = null } = {}) => {
    setCurrentPrompt(prompt);
    setParentStoryId(parent);
    setWriting(true);
    setStoryContent('');
    setPendingDiscard(null);
  };

  const loadPromptById = async (promptId) => {
    const prompt = await getAutobiographyPromptById(promptId).catch(() => null);
    if (prompt) guardDraft(() => beginWriting(prompt));
  };

  const startWriting = async () => {
    const prompt = await getAutobiographyPrompt(undefined, { silent: true }).catch((err) => {
      toast.error(err.message);
      return null;
    });
    if (prompt) guardDraft(() => beginWriting(prompt));
  };

  // Write against a question the user typed themselves. The story still answers
  // a question — it's just theirs rather than one from the bank.
  const startOwnQuestion = () => {
    const question = ownQuestion.trim();
    if (!question) {
      toast.error('Write a question first');
      return;
    }
    guardDraft(() => {
      beginWriting({
        id: CUSTOM_PROMPT_ID,
        themeId: CUSTOM_PROMPT_ID,
        themeLabel: 'Your Own Question',
        text: question
      });
      setOwnQuestion('');
    });
  };

  const skipPrompt = async () => {
    const prompt = await getAutobiographyPrompt(currentPrompt?.id).catch(() => undefined);
    if (prompt === undefined) return;
    if (prompt && prompt.id !== currentPrompt?.id) {
      guardDraft(() => {
        setCurrentPrompt(prompt);
        setStoryContent('');
        setPendingDiscard(null);
      });
    } else {
      toast('No more prompts available right now', { icon: 'ℹ️' });
    }
  };

  const saveStory = async () => {
    if (!storyContent.trim()) {
      toast.error('Write something before saving');
      return;
    }
    setSaving(true);
    // A follow-up and a user-written question both carry their question text in
    // customPromptText — neither has a bank prompt the server could look it up from.
    const opts = (parentStoryId || currentPrompt.id === CUSTOM_PROMPT_ID)
      ? { parentStoryId: parentStoryId || undefined, customPromptText: currentPrompt.text }
      : {};
    const result = await saveAutobiographyStory(currentPrompt.id, storyContent.trim(), opts, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });

    if (result) {
      toast.success(`Story saved (${result.wordCount} words)`);
      closeWriting();
      // Show follow-ups from the saved story if it already has them, otherwise offer to generate
      setFollowUps({ storyId: result.id, prompts: result.followUpPrompts || null });
      setExpandedStory(result.id);
      // Newest first, and only when the story belongs under the active theme filter.
      if (!filterTheme || result.themeId === filterTheme) setStories(prev => [result, ...prev]);
      refreshStats();
      // The prompt just used drops out of the bank, so the menu changes here.
      refreshSuggestions();
      onRefresh?.();
    }
    setSaving(false);
  };

  const handleGenerateFollowUps = async (storyId) => {
    setGeneratingFollowUps(true);
    const result = await generateAutobiographyFollowUps(storyId, selection, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });

    if (result?.followUps) {
      setFollowUps({ storyId, prompts: result.followUps });
      // Update the story in local state
      const { followUps: followUpPrompts, followUpsGeneratedAt } = result;
      setStories(prev => prev.map(s =>
        s.id === storyId ? { ...s, followUpPrompts, followUpsGeneratedAt } : s
      ));
      toast.success('Follow-up questions generated');
    }
    setGeneratingFollowUps(false);
  };

  const handleEvaluateStory = async (storyId) => {
    setEvaluatingStoryId(storyId);
    const result = await evaluateAutobiographyStory(storyId, selection, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });
    if (result?.evaluation) {
      setStories(prev => prev.map(s => (s.id === storyId ? { ...s, evaluation: result.evaluation } : s)));
      toast.success(`Storytelling score: ${result.evaluation.overallScore}/${result.evaluation.maxScore}`);
    }
    setEvaluatingStoryId(prev => (prev === storyId ? null : prev));
  };

  const handleWeaveNarrative = async (storyId) => {
    setWeavingStoryId(storyId);
    const result = await weaveAutobiographyNarrative(storyId, selection, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });
    if (result?.narrative) {
      const wovenNarrative = { text: result.narrative, storyIds: result.storyIds, wovenAt: result.wovenAt };
      setStories(prev => prev.map(s => (s.id === result.firstStoryId ? { ...s, wovenNarrative } : s)));
      toast.success(`Narrative woven from ${result.storyCount} stories`);
    }
    setWeavingStoryId(null);
  };

  // A story's chain is "weavable" once it links to at least one other story
  // (it's part of a follow-up chain as either parent or child).
  const isChainable = useCallback((story) => (
    !!story.parentStoryId || stories.some(s => s.parentStoryId === story.id)
  ), [stories]);

  const startFollowUp = (parentId, questionText, themeId, themeLabel) => {
    guardDraft(() => {
      beginWriting(
        { id: `followup-${parentId}`, themeId, themeLabel, text: questionText },
        { parentStoryId: parentId }
      );
      setFollowUps(null);
    });
  };

  const startEdit = (story) => {
    setPendingEditId(null);
    setEditingStory(story.id);
    setLastEditedId(story.id);
    setEditContent(story.content);
    setEditOriginal(story.content);
    setConfirmingEditCancel(false);
  };

  const handleUpdateStory = async (storyId) => {
    if (!editContent.trim() || updatingStoryId) return;
    setUpdatingStoryId(storyId);
    const result = await updateAutobiographyStory(storyId, editContent.trim(), { silent: true })
      .catch((err) => { toast.error(err.message); return null; });
    setUpdatingStoryId(null);
    if (result) {
      toast.success('Story updated');
      setEditingStory(null);
      setEditContent('');
      setConfirmingEditCancel(false);
      setStories(prev => prev.map(s => (s.id === storyId ? { ...s, ...result } : s)));
      refreshStats();
    }
  };

  const handleDeleteStory = async (storyId) => {
    const result = await deleteAutobiographyStory(storyId, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });
    if (result) {
      toast.success('Story deleted');
      setStories(prev => prev.filter(s => s.id !== storyId).map(s => (
        s.wovenNarrative?.storyIds.includes(storyId) ? { ...s, wovenNarrative: undefined } : s
      )));
      if (editingStory === storyId) {
        setEditingStory(null);
        setEditContent('');
        setConfirmingEditCancel(false);
      }
      setExpandedStory(prev => (prev === storyId ? null : prev));
      setFollowUps(prev => (prev?.storyId === storyId ? null : prev));
      refreshStats();
    }
  };

  // A `type="time"` input fires onChange for every intermediate keystroke,
  // including the empty string while the hour is being retyped — PATCHing each
  // one would 400 against the server's strict HH:MM schema mid-edit, restamp
  // the reminder's updatedAt, and re-register the cron on every partial value.
  // So the field is a local draft that commits on blur, and an unusable value
  // reverts to what is saved rather than being sent.
  const commitReminderTime = async () => {
    const saved = config?.reminder?.time || DEFAULT_REMINDER_TIME;
    if (!isValidTimeString(reminderTimeDraft)) {
      setReminderTimeDraft(saved);
      return;
    }
    if (reminderTimeDraft === saved) return;
    // A rejected save must snap the field back too. Leaving the typed value on
    // screen after a failed PATCH shows a wake-up time that is not the one
    // registered, and the user has no reason to re-save it.
    const result = await handleConfigUpdate({ reminder: { time: reminderTimeDraft } });
    if (!result) setReminderTimeDraft(saved);
  };

  const handleConfigUpdate = async (updates) => {
    const result = await updateAutobiographyConfig(updates, { silent: true })
      .catch((err) => { toast.error(err.message); return null; });
    if (result) {
      setConfig(result);
      toast.success('Settings updated');
    }
    return result;
  };

  const wordCount = countWords(storyContent);

  // "Go Deeper" drops questions written for text that has since changed (the story
  // card still lists them, labelled). Cleared from state, so a theme filter that
  // hides the story can't bring them back.
  const followUpStory = stories.find(s => s.id === followUps?.storyId);
  const followUpsOutdated = !!followUps?.prompts && !!followUpStory
    && predatesEdit(followUpStory, followUpStory.followUpsGeneratedAt);
  useEffect(() => {
    if (followUpsOutdated) setFollowUps(null);
  }, [followUpsOutdated]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  // The settings panel needs loaded config, so the toggle's expanded state
  // follows the panel's presence rather than the raw click state.
  const configPanelOpen = showConfig && !!config;

  return (
    <div className="space-y-6 max-w-4xl">
      <UnsavedChangesConfirm
        guard={leaveGuard}
        question="Discard your unsaved story?"
        label="Discard unsaved story"
        onDiscard={discardAndLeave}
      />
      {/* Header Stats */}
      <div className="flex flex-wrap items-center gap-4">
        <div className="flex items-center gap-2">
          <BookOpen className="w-5 h-5 text-amber-400" />
          <h2 className="text-lg font-semibold text-white">Autobiography</h2>
        </div>
        {stats && (
          <div className="flex flex-wrap gap-3 text-sm text-gray-400">
            <span>{stats.totalStories} stories</span>
            <span>{formatCount(stats.totalWords, { fallback: '0' })} words</span>
            <span>{stats.promptsRemaining} prompts remaining</span>
          </div>
        )}
        <div className="ml-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowConfig(!showConfig)}
            aria-expanded={configPanelOpen}
            aria-controls={configPanelOpen ? 'autobiography-prompt-settings' : undefined}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded text-gray-400 hover:text-white hover:bg-port-card transition-colors"
            title="Settings" aria-label="Settings"
          >
            <Settings size={16} />
          </button>
          <button
            ref={followUps && !writing ? undefined : writeRef}
            onClick={startWriting}
            className="port-btn port-btn-primary flex gap-2"
          >
            <PenLine size={14} />
            Write a Story
          </button>
        </div>
      </div>

      {/* Config Panel */}
      {configPanelOpen && (
        <div id="autobiography-prompt-settings" className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
          <h3 className="text-sm font-medium text-white">Prompt Settings</h3>
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2 text-sm text-gray-300">
              <input
                type="checkbox"
                checked={config.enabled}
                onChange={(e) => handleConfigUpdate({ enabled: e.target.checked })}
                className="rounded border-port-border"
              />
              Enable automatic prompts
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-300">
              Prompt every
              <select
                // The daily prompt job made a saved 12 behave as 24.
                value={config.intervalHours === 12 ? 24 : config.intervalHours}
                onChange={(e) => handleConfigUpdate({ intervalHours: parseInt(e.target.value, 10) })}
                className="bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-white"
              >
                <option value="24">24 hours</option>
                <option value="48">2 days</option>
                <option value="72">3 days</option>
                <option value="168">Weekly</option>
              </select>
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-4 pt-3 border-t border-port-border">
            <label className="flex items-center gap-2 text-sm text-gray-300" htmlFor="autobiography-reminder-enabled">
              <input
                id="autobiography-reminder-enabled"
                type="checkbox"
                checked={config.reminder?.enabled === true}
                onChange={(e) => handleConfigUpdate({ reminder: { enabled: e.target.checked } })}
                className="rounded border-port-border"
              />
              Daily story prompt
            </label>
            <label className="flex items-center gap-2 text-sm text-gray-300" htmlFor="autobiography-reminder-time">
              at
              <input
                id="autobiography-reminder-time"
                type="time"
                value={reminderTimeDraft}
                onChange={(e) => setReminderTimeDraft(e.target.value)}
                onBlur={commitReminderTime}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.repeat) commitReminderTime(); }}
                disabled={config.reminder?.enabled !== true}
                className="bg-port-bg border border-port-border rounded px-2 py-1 text-sm text-white disabled:opacity-50"
              />
            </label>
          </div>
          {config.reminder?.enabled === true && (
            <p className="text-xs text-gray-500">
              Skipped on any day you already wrote a story.
            </p>
          )}
          {config.lastPromptAt && (
            <p className="text-xs text-gray-500">
              Last prompt: {formatDateTime(config.lastPromptAt)}
            </p>
          )}
        </div>
      )}

      {/* Story ideas — the same menu the daily prompt offers, plus your own question */}
      {!writing && (
        <div className="bg-port-card border border-port-border rounded-lg p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Lightbulb className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-medium text-white">Story ideas</h3>
            <span className="text-xs text-gray-500">Every story answers a question</span>
          </div>
          {suggestionsState === 'error' && (
            <ListLoadError what="story ideas" error={suggestionsError} onRetry={refreshSuggestions} />
          )}
          {suggestions.length > 0 && (
            <div className="space-y-2">
              {suggestions.map((prompt) => (
                <button
                  key={prompt.id}
                  onClick={() => guardDraft(() => beginWriting(prompt))}
                  className="w-full text-left p-3 rounded-lg bg-port-bg border border-port-border hover:border-port-accent/50 transition-colors group"
                >
                  <div className="flex items-start gap-2">
                    <PenLine size={14} className="mt-0.5 text-port-accent/60 group-hover:text-port-accent shrink-0" />
                    <span className="text-sm text-gray-300 group-hover:text-white">
                      <span className="text-xs text-port-accent mr-2">{prompt.themeLabel}</span>
                      {prompt.text}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          )}
          <div className="space-y-2">
            <label htmlFor="autobiography-own-question" className="flex items-center gap-1.5 text-xs text-gray-400">
              <HelpCircle size={12} />
              Or answer your own question
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id="autobiography-own-question"
                type="text"
                value={ownQuestion}
                maxLength={500}
                onChange={(e) => setOwnQuestion(e.target.value)}
                // !e.repeat: a held Enter would otherwise auto-repeat into the story
                // textarea that mounts autoFocused (client/src/AGENTS.md).
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.repeat) startOwnQuestion(); }}
                placeholder="Why do I like black licorice?"
                className="flex-1 bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white placeholder-gray-600 focus:outline-hidden focus:border-port-accent/50"
              />
              <button
                onClick={startOwnQuestion}
                disabled={!ownQuestion.trim()}
                className="port-btn port-btn-primary"
              >
                Answer it
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Follow-up Suggestions (shown after saving a story) */}
      {followUps && !writing && (
        <div ref={writeRef} role="group" aria-label="Go Deeper" className="bg-port-card border border-amber-500/30 rounded-lg p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-amber-400" />
              <h3 className="text-sm font-medium text-amber-300">Go Deeper</h3>
            </div>
            <button
              onClick={() => setFollowUps(null)}
              aria-label="Close"
              className="p-1 text-gray-500 hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <X size={14} />
            </button>
          </div>
          {followUps.prompts ? (
            <div className="space-y-2">
              <p className="text-xs text-gray-400">Click a question to continue writing about this story:</p>
              {followUps.prompts.map((question, i) => {
                const story = stories.find(s => s.id === followUps.storyId);
                return (
                  <button
                    key={i}
                    onClick={() => startFollowUp(
                      followUps.storyId,
                      question,
                      story?.themeId || 'unknown',
                      story?.themeLabel || 'Unknown'
                    )}
                    className="w-full text-left p-3 rounded-lg bg-port-bg border border-port-border hover:border-amber-500/50 transition-colors group"
                  >
                    <div className="flex items-start gap-2">
                      <MessageCircle size={14} className="mt-0.5 text-amber-400/60 group-hover:text-amber-400 shrink-0" />
                      <span className="text-sm text-gray-300 group-hover:text-white">{question}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={() => handleGenerateFollowUps(followUps.storyId)}
              disabled={generatingFollowUps}
              className="flex items-center gap-2 px-3 py-2 bg-amber-500/10 text-amber-300 rounded text-sm hover:bg-amber-500/20 transition-colors disabled:opacity-50"
            >
              {generatingFollowUps
                ? <BrailleSpinner />
                : <Sparkles size={14} />}
              {generatingFollowUps ? 'Generating...' : 'Generate follow-up questions'}
            </button>
            <DefaultModelRunsOn />
            </div>
          )}
        </div>
      )}

      {/* Writing Mode */}
      {writing && currentPrompt && (
        <div className="bg-port-card border border-port-accent/30 rounded-lg p-6 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div>
              {parentStoryId && (
                <div className="flex items-center gap-1 mb-1">
                  <Link2 size={12} className="text-amber-400" />
                  <span className="text-xs text-amber-400">Follow-up</span>
                </div>
              )}
              <span className="text-xs font-medium text-port-accent uppercase tracking-wide">
                {currentPrompt.themeLabel}
              </span>
              {/* A status: Skip keeps the keyboard and changes this text. */}
              <p id={questionId} role="status" className="text-white text-lg mt-1">{currentPrompt.text}</p>
            </div>
            <button
              type="button"
              onClick={() => guardDraft(closeWriting)}
              aria-label="Close"
              className="p-1 text-gray-500 hover:text-white min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <X size={16} />
            </button>
          </div>

          <textarea
            aria-label="Your story"
            aria-describedby={questionId}
            value={storyContent}
            onChange={(e) => setStoryContent(e.target.value)}
            placeholder="Start writing your story... Take about 5 minutes."
            className="w-full h-64 bg-port-bg border border-port-border rounded-lg p-4 text-white text-sm resize-y focus:outline-hidden focus:border-port-accent/50 placeholder-gray-600"
            autoFocus
          />

          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3 text-sm text-gray-400">
              <span>{formatCount(wordCount)} words</span>
              <Clock size={14} />
              <span>~{Math.max(1, Math.round(wordCount / 150))} min read</span>
            </div>
            <div className="flex items-center gap-2">
              {/* Skip swaps in a different BANK prompt — meaningless for a
                  follow-up or a question the user wrote themselves. */}
              {!parentStoryId && currentPrompt.id !== CUSTOM_PROMPT_ID && (
                <button
                  type="button"
                  onClick={skipPrompt}
                  className="flex items-center gap-1 px-3 py-2 text-sm text-gray-400 hover:text-white transition-colors"
                  title="Get a different prompt"
                >
                  <SkipForward size={14} />
                  Skip
                </button>
              )}
              <button
                type="button"
                onClick={saveStory}
                disabled={saving || !storyContent.trim()}
                className="port-btn port-btn-primary flex gap-2"
              >
                {saving ? <BrailleSpinner /> : <Send size={14} />}
                Save Story
              </button>
            </div>
          </div>
          {pendingDiscard && (
            <InlineConfirmRow
              question="Discard unsaved draft?"
              confirmText="Discard"
              confirmTitle="Discard draft"
              cancelText="Keep writing"
              cancelTitle="Keep writing"
              autoFocus
              dismissOnEscape
              onConfirm={() => pendingDiscard.run()}
              onCancel={() => setPendingDiscard(null)}
            />
          )}
        </div>
      )}

      {/* Theme Filter */}
      {themesState === 'error' && (
        <ListLoadError what="story themes" error={themesError} onRetry={retryThemes} />
      )}
      {(stories.length > 0 || filterTheme) && (
        <div role="group" aria-label="Filter stories by theme" className="flex flex-wrap gap-2">
          <button
            type="button"
            aria-pressed={!filterTheme}
            onClick={() => setFilterTheme(null)}
            className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
              !filterTheme
                ? 'bg-port-accent text-port-on-accent'
                : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
            }`}
          >
            All
          </button>
          {themes.map((theme) => (
            <button
              type="button"
              key={theme.id}
              aria-pressed={filterTheme === theme.id}
              onClick={() => setFilterTheme(filterTheme === theme.id ? null : theme.id)}
              className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                filterTheme === theme.id
                  ? 'bg-port-accent text-port-on-accent'
                  : 'bg-port-card text-gray-400 hover:text-white border border-port-border'
              }`}
            >
              {theme.label}
              {stats?.byTheme?.[theme.id] ? ` (${stats.byTheme[theme.id]})` : ''}
            </button>
          ))}
        </div>
      )}

      {/* Stories List */}
      <div ref={listRef} role="group" aria-label="Stories" className="space-y-6">
      {storiesState === 'loading' && (
        <div className="flex items-center justify-center py-8">
          <BrailleSpinner text="Loading stories" />
        </div>
      )}
      {storiesState === 'error' && (
        <ListLoadError what="stories" error={storiesError} onRetry={retryStories} />
      )}
      {storiesState === 'ready' && stories.length === 0 && !writing && (
        <div className="text-center py-12 text-gray-500">
          <BookOpen className="w-12 h-12 mx-auto mb-3 opacity-50" />
          <p className="text-lg">No stories yet</p>
          <p className="text-sm mt-1">Click "Write a Story" to get your first prompt</p>
        </div>
      )}

      {stories.map((story) => {
        const isExpanded = expandedStory === story.id;
        const isEditing = editingStory === story.id;
        const first = isExpanded ? firstOfChain(story, stories) : null;
        const narrative = first?.wovenNarrative;

        return (
          <div
            key={story.id}
            className="bg-port-card border border-port-border rounded-lg overflow-hidden"
          >
            <button
              type="button"
              onClick={() => setExpandedStory(isExpanded ? null : story.id)}
              aria-expanded={isExpanded}
              aria-controls={isExpanded ? `autobiography-story-${story.id}` : undefined}
              className="w-full flex items-center justify-between p-4 text-left hover:bg-port-bg/50 transition-colors"
            >
              <span className="block flex-1 min-w-0">
                <span className="flex items-center gap-2 mb-1">
                  <span className="text-xs font-medium text-port-accent">{story.themeLabel}</span>
                  {story.parentStoryId && (
                    <span className="flex items-center gap-0.5 text-xs text-amber-400">
                      <Link2 size={10} />
                      follow-up
                    </span>
                  )}
                  <span className="text-xs text-gray-500">{formatCount(story.wordCount)} words</span>
                  <span className="text-xs text-gray-600">
                    {formatDateNumeric(story.createdAt)}
                  </span>
                </span>
                <span className="block text-sm text-gray-300 truncate">{story.promptText}</span>
              </span>
              {isExpanded ? <ChevronUp size={16} className="text-gray-500 shrink-0" /> : <ChevronDown size={16} className="text-gray-500 shrink-0" />}
            </button>

            {isExpanded && (
              <div id={`autobiography-story-${story.id}`} className="border-t border-port-border p-4 space-y-3">
                {isEditing ? (
                  <>
                    <textarea
                      ref={editRef}
                      aria-label="Edit story"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      className="w-full h-48 bg-port-bg border border-port-border rounded p-3 text-white text-sm resize-y focus:outline-hidden focus:border-port-accent/50"
                    />
                    <div className="flex items-center gap-2 justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          if (editDirty) setConfirmingEditCancel(true);
                          else { setEditingStory(null); setEditContent(''); }
                        }}
                        className="min-h-9 pointer-coarse:min-h-11 px-3 py-1.5 text-sm text-gray-400 hover:text-white"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleUpdateStory(story.id)}
                        disabled={updatingStoryId !== null}
                        className="port-btn port-btn-primary flex gap-1 min-h-9 pointer-coarse:min-h-11"
                      >
                        {updatingStoryId === story.id ? <BrailleSpinner /> : <Save size={12} />}
                        Save
                      </button>
                    </div>
                    {confirmingEditCancel && (
                      <InlineConfirmRow
                        question="Discard unsaved draft?"
                        confirmText="Discard"
                        confirmTitle="Discard edits"
                        cancelText="Keep editing"
                        cancelTitle="Keep editing"
                        dismissOnEscape
                        onConfirm={() => { setConfirmingEditCancel(false); setEditingStory(null); setEditContent(''); }}
                        onCancel={() => setConfirmingEditCancel(false)}
                      />
                    )}
                  </>
                ) : (
                  <>
                    <p className="text-sm text-white whitespace-pre-wrap leading-relaxed">
                      {story.content}
                    </p>

                    {/* Follow-up prompts inline */}
                    {story.followUpPrompts?.length > 0 && (
                      <div ref={story.id === followUps?.storyId ? followUpsRef : undefined} role="group" aria-label="Follow-up questions" className="mt-3 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-xs text-amber-400 flex items-center gap-1">
                            <Sparkles size={12} />
                            Follow-up questions
                          </p>
                          {predatesEdit(story, story.followUpsGeneratedAt) && (
                            <>
                              <Pill tone="warning">From an earlier version</Pill>
                              <button
                                type="button"
                                onClick={() => handleGenerateFollowUps(story.id)}
                                disabled={generatingFollowUps}
                                className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-amber-400 hover:text-amber-300 disabled:opacity-50"
                              >
                                {generatingFollowUps && <BrailleSpinner />}
                                Regenerate
                              </button>
                            </>
                          )}
                        </div>
                        {story.followUpPrompts.map((q, i) => (
                          <button
                            key={i}
                            onClick={() => startFollowUp(story.id, q, story.themeId, story.themeLabel)}
                            className="w-full text-left p-2 rounded bg-port-bg/50 border border-port-border/50 hover:border-amber-500/40 transition-colors group"
                          >
                            <div className="flex items-start gap-2">
                              <MessageCircle size={12} className="mt-0.5 text-amber-400/50 group-hover:text-amber-400 shrink-0" />
                              <span className="text-xs text-gray-400 group-hover:text-gray-200">{q}</span>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}

                    {/* Storytelling-craft score */}
                    <StoryCraftPanel evaluation={story.evaluation} stale={predatesEdit(story, story.evaluation?.evaluatedAt)} />

                    {/* Woven narrative for this chain */}
                    {narrative && (
                      <div role="group" aria-label="Woven narrative" className="mt-3 bg-port-bg border border-port-border rounded-lg p-4 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-xs text-port-text-muted flex flex-wrap items-center gap-2">
                            <span className="flex items-center gap-1">
                              <ScrollText size={12} />
                              Woven narrative ({narrative.storyIds.length} stories)
                            </span>
                            {isNarrativeOutdated(first, stories) && <Pill tone="warning">Out of date: the stories changed</Pill>}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyToClipboard(narrative.text, 'Narrative copied')}
                            className="min-h-9 pointer-coarse:min-h-11 px-2 text-xs text-port-text-muted hover:text-port-text transition-colors"
                          >
                            Copy
                          </button>
                        </div>
                        <p className="text-sm text-white whitespace-pre-wrap leading-relaxed">
                          {narrative.text}
                        </p>
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 justify-end pt-2 border-t border-port-border/50">
                      <DefaultModelRunsOn className="mr-auto" />
                      <button
                        type="button"
                        onClick={() => handleEvaluateStory(story.id)}
                        disabled={evaluatingStoryId === story.id}
                        className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-emerald-400/70 hover:text-emerald-400 transition-colors disabled:opacity-50"
                        title="Score this story against the seven storytelling moves and CART"
                      >
                        {evaluatingStoryId === story.id ? <BrailleSpinner /> : <Gauge size={12} />}
                        {story.evaluation ? 'Re-score' : 'Score craft'}
                      </button>
                      {isChainable(story) && (
                        <button
                          type="button"
                          onClick={() => handleWeaveNarrative(story.id)}
                          disabled={weavingStoryId === story.id}
                          className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-amber-400/70 hover:text-amber-400 transition-colors disabled:opacity-50"
                          title={narrative ? 'Weave this chain of stories again and replace the saved narrative' : 'Weave this chain of stories into one cohesive narrative'}
                        >
                          {weavingStoryId === story.id ? <BrailleSpinner /> : <ScrollText size={12} />}
                          {narrative ? 'Weave again' : 'Weave'}
                        </button>
                      )}
                      {!story.followUpPrompts && (
                        <button
                          type="button"
                          onClick={() => handleGenerateFollowUps(story.id)}
                          disabled={generatingFollowUps}
                          className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-amber-400/70 hover:text-amber-400 transition-colors disabled:opacity-50"
                        >
                          {generatingFollowUps ? <BrailleSpinner /> : <Sparkles size={12} />}
                          Follow-ups
                        </button>
                      )}
                      <button
                        ref={story.id === lastEditedId ? editRef : undefined}
                        type="button"
                        onClick={() => (editDirty ? setPendingEditId(story.id) : startEdit(story))}
                        className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-gray-400 hover:text-white transition-colors"
                      >
                        <PenLine size={12} />
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => requestDelete(story.id)}
                        className="flex items-center gap-1 min-h-9 pointer-coarse:min-h-11 px-2 py-1 text-xs text-gray-400 hover:text-red-400 transition-colors"
                      >
                        <Trash2 size={12} />
                        Delete
                      </button>
                    </div>
                    {pendingEditId === story.id && editDirty && (
                      <InlineConfirmRow
                        question="You have unsaved edits to another story. Discard them?"
                        confirmText="Discard"
                        confirmTitle="Discard edits"
                        cancelText="Keep them"
                        cancelTitle="Keep edits"
                        dismissOnEscape
                        onConfirm={() => startEdit(story)}
                        onCancel={() => setPendingEditId(null)}
                      />
                    )}
                    {isConfirming(story.id) && (
                      <InlineConfirmRow
                        question={narrative?.storyIds.includes(story.id)
                          ? 'Delete this story and the narrative woven from it? This cannot be undone.'
                          : 'Delete this story? This cannot be undone.'}
                        confirmTitle="Confirm delete"
                        cancelTitle="Cancel delete"
                        onConfirm={() => confirmDelete(() => handleDeleteStory(story.id))}
                        onCancel={cancelDelete}
                      />
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        );
      })}
      </div>
    </div>
  );
}

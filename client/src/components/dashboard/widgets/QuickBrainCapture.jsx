// Captures a note to Brain from the dashboard.

import { useState, useMemo, useRef, useEffect } from 'react';
import { Link } from '../../../lib/router/index.js';
import { ChevronDown, ClipboardPaste, Film, Send, Sliders, Sparkles, X } from '../../icons';
import toast from '../../ui/Toast';
import { getYoutubeIngestSettings, captureBrainThought } from '../../../services/apiBrain.js';
import { useLocalStorageBool } from '../../../hooks/useLocalStorageBool.js';
import { useRepoIntake } from '../../../hooks/useRepoIntake.js';
import useYoutubeIngest from '../../useYoutubeIngest.js';
import { parseBareUrl } from '../../../lib/bareUrl';
import { readClipboard } from '../../../lib/clipboard';
import { INGEST_OPTIONS, ingestOptionsFromSettings, isYoutubeVideoUrl } from '../../../lib/youtubeUrl';
import RepoIntakeOptions from '../../brain/RepoIntakeOptions';
import RepoStudyFields from '../../brain/RepoStudyFields';
import useRepoStudyConfig from '../../../hooks/useRepoStudyConfig';
import { useFailedCaptures } from '../../../hooks/useFailedCaptures';
import FailedCaptureList from '../../brain/FailedCaptureList';
import ProgressBar from '../../ui/ProgressBar';
import ToggleChip from '../../ui/ToggleChip';
import WidgetUnavailable from '../WidgetUnavailable.jsx';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';

const LINK_NOTE_LIMIT = 2000;

export default function QuickBrainCapture() {
  const [input, setInput] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const inputRef = useRef(null);
  // Sticky "Creative" flag (shared key with the Inbox capture toggle) so a
  // creative thought captured here is flagged for the catalog the same way.
  const [creative, setCreative] = useLocalStorageBool('brain.captureCreative', false);

  // Mirrors the server's filing rule (client/src/lib/bareUrl.js) so the hint and
  // the Creative lockout match where the capture actually lands.
  const isUrl = useMemo(() => !!parseBareUrl(input), [input]);
  // A single-video YouTube URL takes a different path entirely (ingest, not
  // capture) and unlocks the advanced panel below.
  const isYoutube = useMemo(() => isYoutubeVideoUrl(input), [input]);
  // A bare repo URL is cloned on capture, which unlocks the two post-clone
  // agent opt-ins (malware scan / repo study).
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [ingestOpts, setIngestOpts] = useState(null);
  const analysis = useRepoStudyConfig({ enabled: isYoutube && showAdvanced });
  const { studyContext: agentPrompt, setStudyContext: setAgentPrompt } = analysis;
  const [workMode, setWorkMode] = useState('issues');
  const [tagsInput, setTagsInput] = useState('');
  const [linkNote, setLinkNote] = useState('');
  const repoIntake = useRepoIntake(input, linkNote);

  // Server-side defaults for the checkboxes, so a user who always wants audio
  // sets it once in settings instead of every capture.
  //
  // Fetched as soon as a YouTube URL is in the box — NOT when the panel opens.
  // The panel is optional: the common path is paste-and-send without ever
  // expanding it, and seeding only on open meant those saved defaults never
  // governed the submit that actually matters (a configured "always download
  // audio" silently sent transcript-only). Still lazy enough that a dashboard
  // showing this widget pays nothing until a YouTube link is typed.
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [settingsAttempt, setSettingsAttempt] = useState(0);
  const settingsReady = ingestOpts !== null;
  useEffect(() => {
    if (!isYoutube || settingsReady) return;
    let active = true;
    setSettingsFailed(false);
    getYoutubeIngestSettings({ silent: true })
      .then(settings => {
        if (active) setIngestOpts(ingestOptionsFromSettings(settings));
      })
      .catch(() => {
        if (active) setSettingsFailed(true);
      });
    return () => { active = false; };
  }, [isYoutube, settingsReady, settingsAttempt]);

  const failedCaptures = useFailedCaptures();
  // Which failed row a YouTube Retry came from, so its kickoff outcome updates
  // or retires that row instead of stacking a new one.
  const retryingYoutubeRef = useRef(null);

  const ingest = useYoutubeIngest({
    onComplete: () => {
      setAgentPrompt('');
      setTagsInput('');
    },
    // The kickoff was rejected (the toast still fires): keep the exact request —
    // URL, note, selected options, agent brief — in a "Not saved" row.
    onKickoffError: (err, body) => {
      const failedId = retryingYoutubeRef.current;
      retryingYoutubeRef.current = null;
      failedCaptures.fail({ kind: 'youtube', body }, err?.message || 'Failed to start the ingest', failedId ?? undefined);
    },
    onKickoffSuccess: () => {
      const failedId = retryingYoutubeRef.current;
      retryingYoutubeRef.current = null;
      if (failedId) failedCaptures.discard(failedId);
    },
  });

  const linkNoteOverLimit = isUrl && isTextOverLimit(linkNote, LINK_NOTE_LIMIT);
  const nothingSelected = !INGEST_OPTIONS.some((o) => ingestOpts?.[o.key]);

  const studyOverLimit = !!repoIntake.repo && repoIntake.options.learn && repoIntake.studyContextOverLimit;
  const handleSubmit = async (e) => {
    e?.preventDefault();
    const text = input.trim();
    if (!text || submittingRef.current || linkNoteOverLimit || studyOverLimit) return;
    const note = isUrl ? linkNote.trim() : '';

    if (isYoutube) {
      // One ingest at a time; a thought is never held up by it.
      if (ingest.active || !settingsReady) return;
      if (nothingSelected) {
        toast.error('Pick at least one of transcript, video, or audio');
        return;
      }
      // The ingest job is long-running and streams its own progress/toasts, so
      // the input clears immediately and the widget stays usable.
      setInput('');
      setLinkNote('');
      const { studyContext: _context, ...agentOptions } = analysis.studyPayload();
      ingest.start(Object.freeze({
        url: text,
        ...ingestOpts,
        ...(note ? { note } : {}),
        agentPrompt: agentPrompt.trim(),
        ...(agentPrompt.trim() ? { ...agentOptions, workMode } : {}),
        tags: tagsInput.split(',').map((t) => t.trim()).filter(Boolean),
      }));
      return;
    }

    // Synchronous ref lock prevents duplicate requests from rapid clicks/Enter
    submittingRef.current = true;
    setIsSubmitting(true);
    // Clear input immediately so user can keep typing
    setInput('');

    // Everything goes through capture — the server files a text that is nothing
    // but a URL straight to Links (re-pasting a saved URL reuses it instead of
    // erroring), so this surface doesn't need its own link-vs-thought branch.
    // It ignores the sticky Creative flag for a URL; dropping it here too keeps
    // the request honest about what will be stored.
    // `intakeFor` re-derives from the submitted text, so a sticky tick can't ride
    // along on a capture that is no longer a repo URL.
    const payload = Object.freeze({
      kind: 'thought',
      text,
      note,
      creative: creative && !isUrl,
      repoIntake: repoIntake.intakeFor(text),
    });
    // The note and study brief now live in the payload, so they clear with the
    // composer instead of on acknowledgement (which could wipe the next draft's).
    repoIntake.setStudyContext('');
    setLinkNote('');
    await sendCapture(payload);
    submittingRef.current = false;
    setIsSubmitting(false);
  };

  // Sends one thought/link capture from its retained payload. A rejection keeps
  // the payload in a persistent "Not saved" row; the composer is never touched.
  const sendCapture = async (payload, failedId) => {
    const captureOptions = { creative: payload.creative, repoIntake: payload.repoIntake };
    if (payload.note) captureOptions.note = payload.note;
    const result = await captureBrainThought(payload.text, undefined, undefined, captureOptions, { silent: true }).catch(err => {
      const message = err.message || 'Failed to capture';
      toast.error(message);
      failedCaptures.fail(payload, message, failedId);
      return null;
    });
    if (result) {
      if (failedId) failedCaptures.discard(failedId);
      toast.success(result.message || 'Captured');
    }
    return result;
  };

  // Explicit Retry only: re-sends the retained payload (with any edit made in
  // the row) once, and leaves the composer draft and its options alone.
  const handleRetryFailed = (failure, text) => {
    if (!failedCaptures.markRetrying(failure.id)) return;
    if (failure.payload.kind === 'youtube') {
      retryingYoutubeRef.current = failure.id;
      ingest.start(Object.freeze({ ...failure.payload.body, url: text }));
      return;
    }
    return sendCapture({ ...failure.payload, text }, failure.id);
  };

  // Paste without having to click into the box first — the usual flow here is
  // "copy a link somewhere else, come back, capture". Clipboard text replaces the
  // field: this widget captures one item at a time and clears itself on submit.
  const handlePaste = async () => {
    const text = await readClipboard();
    // null = clipboard unreadable (insecure origin, denied permission); '' = an
    // empty clipboard. Different problems, different fixes for the user.
    if (text === null) {
      toast.error('Clipboard unavailable — paste into the box instead');
      inputRef.current?.focus();
      return;
    }
    const trimmed = text.trim();
    if (!trimmed) {
      toast.error('Clipboard is empty');
      return;
    }
    setInput(trimmed);
    if (!parseBareUrl(trimmed)) setLinkNote('');
    inputRef.current?.focus();
  };

  const toggleOption = (key) => setIngestOpts((prev) => ({ ...prev, [key]: !prev[key] }));

  return (
    <div className="@container bg-port-card border border-port-border rounded-xl p-4">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-semibold text-white">Quick Capture</h2>
        <Link to="/brain/inbox" className="text-xs text-gray-500 hover:text-port-accent transition-colors">
          Brain &rarr;
        </Link>
      </div>
      <form onSubmit={handleSubmit} className="flex flex-wrap gap-2">
        <label htmlFor="quick-brain-input" className="sr-only">Capture a thought or URL</label>
        <input
          id="quick-brain-input"
          ref={inputRef}
          type="text"
          placeholder="Thought, URL, or YouTube link..."
          value={input}
          onChange={e => {
            const value = e.target.value;
            setInput(value);
            if (!parseBareUrl(value)) setLinkNote('');
          }}
          className="min-w-0 grow basis-full @sm:basis-0 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
        />
        <button
          type="button"
          onClick={handlePaste}
          aria-label="Paste from clipboard"
          title="Paste from clipboard"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center px-2.5 py-2 rounded-lg border border-port-border bg-port-bg text-gray-400 hover:text-gray-200 text-sm transition-colors min-h-[40px]"
        >
          <ClipboardPaste size={14} />
        </button>
        {isYoutube ? (
          <button
            type="button"
            onClick={() => setShowAdvanced(v => !v)}
            disabled={!settingsReady}
            aria-expanded={showAdvanced}
            aria-controls="quick-brain-advanced"
            aria-label="Toggle ingest options"
            className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center px-2.5 py-2 rounded-lg border text-sm transition-colors min-h-[40px] ${showAdvanced
              ? 'bg-red-500/20 text-red-300 border-red-500/40'
              : 'bg-port-bg text-gray-400 border-port-border hover:text-gray-200'}`}
            title="YouTube ingest options"
          >
            <Sliders size={14} />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setCreative(v => !v)}
            aria-pressed={creative}
            aria-label="Toggle creative capture mode"
            disabled={isUrl}
            className={`pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center px-2.5 py-2 rounded-lg border text-sm transition-colors min-h-[40px] disabled:opacity-40 disabled:cursor-not-allowed ${creative
              ? 'bg-purple-500/20 text-purple-300 border-purple-500/40'
              : 'bg-port-bg text-gray-400 border-port-border hover:text-gray-200'}`}
            title={isUrl ? 'URLs are saved as links, not creative ideas' : 'Creative mode: flag this thought for the Catalog'}
          >
            <Sparkles size={14} />
          </button>
        )}
        <button
          type="submit"
          disabled={!input.trim() || isSubmitting || linkNoteOverLimit || studyOverLimit || (isYoutube && (ingest.active || !settingsReady))}
          aria-label="Capture"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center gap-1 px-3 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-50 min-h-[40px]"
        >
          <Send size={14} />
        </button>
      </form>

      {isUrl && (
        <div className="mt-3">
          <label htmlFor="quick-brain-note" className="block text-xs text-gray-400 mb-1">
            Why are you saving this link? <span className="text-gray-600">(optional)</span>
          </label>
          <LimitedTextarea
            id="quick-brain-note"
            rows={2}
            limit={LINK_NOTE_LIMIT}
            value={linkNote}
            onChange={e => setLinkNote(e.target.value)}
            placeholder="e.g. Read later, share with the team, or turn into a future task"
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm resize-y"
          />
        </div>
      )}

      {isYoutube && settingsFailed && (
        <div className="mt-2">
          <WidgetUnavailable message="Could not load ingest settings" onRetry={() => setSettingsAttempt(n => n + 1)} />
        </div>
      )}

      {isYoutube && settingsReady && showAdvanced && (
        <div id="quick-brain-advanced" className="mt-3 pt-3 border-t border-port-border space-y-3">
          <div className="flex flex-wrap gap-2">
            {INGEST_OPTIONS.map(({ key, label, hint }) => (
              <ToggleChip
                key={key}
                id={`quick-brain-${key}`}
                label={label}
                hint={hint}
                checked={ingestOpts[key]}
                onToggle={() => toggleOption(key)}
              />
            ))}
          </div>

          <RepoStudyFields
            idPrefix="quick-brain-youtube"
            {...analysis}
            targetAppLabel="Analyze for app"
            contextLabel="What should an agent do with this?"
            contextPlaceholder="Describe what to learn or improve. A non-empty request queues an Agent Ops agent."
          />
          <ToggleChip
            id="quick-brain-youtube-implement"
            label="Do the work immediately"
            hint="On: implement applicable changes in the selected app. Off: file actionable issues in its configured project tracker. A request above is required to start an agent."
            checked={workMode === 'implement'}
            onToggle={() => setWorkMode(mode => mode === 'issues' ? 'implement' : 'issues')}
          />
          <p className="text-xs text-gray-500">
            {workMode === 'implement' ? 'Agent will implement changes using an isolated worktree and PR.' : 'Agent will file issues in the selected app’s project tracker.'}
          </p>

          <div>
            <label htmlFor="quick-brain-tags" className="block text-xs text-gray-400 mb-1">
              Tags <span className="text-gray-600">(comma separated)</span>
            </label>
            <input
              id="quick-brain-tags"
              type="text"
              value={tagsInput}
              onChange={e => setTagsInput(e.target.value)}
              placeholder="writing-tools, research"
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm"
            />
          </div>
        </div>
      )}

      <RepoIntakeOptions
        idPrefix="quick-brain-repo"
        {...repoIntake}
      />

      <FailedCaptureList
        idPrefix="quick-brain-failed"
        failures={failedCaptures.failures}
        getText={(f) => f.payload.kind === 'youtube' ? f.payload.body.url : f.payload.text}
        getNote={(f) => f.payload.kind === 'youtube' ? f.payload.body.note : f.payload.note}
        onRetry={handleRetryFailed}
        onDiscard={failedCaptures.discard}
        retryDisabled={ingest.active}
      />

      {ingest.active && (
        <div className="mt-3 flex items-center gap-2 text-xs text-gray-400">
          <Film size={14} className="text-red-400 shrink-0" />
          <span aria-live="polite" className="capitalize">{ingest.stage || 'starting'}…</span>
          <ProgressBar
            percent={ingest.percent}
            label="YouTube video ingest progress"
            className="flex-1"
          />
          <button
            type="button"
            onClick={ingest.cancel}
            aria-label="Cancel ingest"
            className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 hover:text-red-400 transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {input.trim() && !ingest.active && (!isYoutube || settingsReady) && (
        <p className="mt-2 text-xs text-gray-500">
          {isYoutube ? (
            <button
              aria-expanded={Boolean(showAdvanced)}
              type="button"
              onClick={() => setShowAdvanced(v => !v)}
              className="inline-flex items-center gap-1 hover:text-gray-300 transition-colors"
            >
              Will ingest {INGEST_OPTIONS.filter(o => ingestOpts[o.key]).map(o => o.label.toLowerCase()).join(' + ') || 'nothing — pick an option'}
              <ChevronDown aria-hidden="true" size={12} className={showAdvanced ? 'rotate-180 transition-transform' : 'transition-transform'} />
            </button>
          ) : repoIntake.repo ? 'Will save as link and clone the repo' : isUrl ? 'Will save as link' : creative ? 'Will capture as a creative thought' : 'Will capture as thought'}
        </p>
      )}
    </div>
  );
}

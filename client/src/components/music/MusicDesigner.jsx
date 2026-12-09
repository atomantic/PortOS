/**
 * MusicDesigner (#4305) — the Music studio's Generate tab, as a stepped
 * designer instead of a bare three-field form.
 *
 *   concept → description → lyrics (optional) → render
 *
 * The user starts from a short reference/vibe ("a cross between X and Y"), an
 * AI provider of their choosing expands it into a rich, genre-dense musical
 * description, they optionally generate lyrics from that description plus their
 * own extra guidance, and the render step either hands it to an audio model
 * (`MusicGenPanel`), asks the AI to DRAW the waveform itself (`WaveformPanel`,
 * `?engine=drawn`) and plays that drawing back in the browser, or asks it to
 * write the piece as code (`CodePanel`, `?engine=code`; Strudel, Tone.js,
 * SuperCollider or Walzer, picked by `?lang=`) that a sandboxed player runs
 * and records. `?lang=walzer&demo=1` opens Walzer with its shipped demo song. Every
 * step's output lands in an editable textarea — **the AI drafts, the human owns
 * the text** — and every step stays revisitable from the step bar.
 *
 * Two constraints shape this component:
 *
 * - **No cold-bootstrap LLM calls** (root AGENTS.md). Both provider calls fire
 *   only from an explicit button press in the same interaction — nothing runs
 *   on mount, on blur, or ahead of the user.
 * - **Selection lives in the URL.** The active step is the `:id` slot of the
 *   existing `music/:tab/:id` route (`/music/generate/description`), while the
 *   persisted draft track rides in `?trackId=…`, so the wizard is deep-linkable
 *   and reload-safe. Provider/model/effort pins and meta-prompt overrides
 *   persist to `settings.music.designer` too.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from '../../lib/router/index.js';
import {
  AudioLines, AudioWaveform, Brush, ChevronDown, ChevronUp, Code2, FileText, Lightbulb, Loader2, Mic2, Sparkles, Wand2,
} from '../icons';
import CodePanel from './CodePanel';
import MusicGenPanel from './MusicGenPanel';
import SunoMcpPanel from './SunoMcpPanel.jsx';
import WaveformPanel from './WaveformPanel';
import { FIELD_CLASS, GHOST_BTN, LABEL_CLASS, PRIMARY_BTN } from './designerStyles';
import ProviderModelSelector from '../ProviderModelSelector';
import ListLoadError from '../ui/ListLoadError';
import TabPills from '../ui/TabPills';
import SentPromptPanel from '../media/SentPromptPanel';
import toast from '../ui/Toast';
import useMounted from '../../hooks/useMounted';
import useProviderModels from '../../hooks/useProviderModels';
import { safeReadStorage, safeRemoveStorage, safeWriteStorage } from '../../lib/safeStorage.js';
import { createTrack, getTrack, updateTrack } from '../../services/apiTracks.js';
import { describeMusic, generateLyrics } from '../../services/apiMusic.js';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';

const STEPS = [
  { id: 'concept', label: 'Concept', icon: Lightbulb },
  { id: 'description', label: 'Description', icon: FileText },
  { id: 'lyrics', label: 'Lyrics', icon: Mic2 },
  { id: 'render', label: 'Render', icon: AudioLines },
];
const STEP_IDS = STEPS.map((s) => s.id);
// How the render step turns the description into sound: an on-device/remote
// audio model, a spectrogram the AI paints stroke by stroke, or code the AI
// writes. Rides in `?engine=` (absent = the audio model).
const RENDER_ENGINES = [
  { id: 'model', label: 'Audio model', icon: AudioWaveform },
  { id: 'suno', label: 'Suno', icon: Mic2 },
  { id: 'drawn', label: 'Drawn waveform', icon: Brush },
  { id: 'code', label: 'Code', icon: Code2 },
];
const DEFAULT_ENGINE = 'model';
const ENGINE_IDS = RENDER_ENGINES.map((e) => e.id);
// The engines where the chosen AI provider writes the music itself. Both panels
// take the same props; the audio model gets MusicGenPanel instead.
const LLM_ENGINE_PANELS = { drawn: WaveformPanel, code: CodePanel };
const PROMPT_HINTS = {
  model: 'Required. This editable description is the prompt sent to the selected audio engine.',
  suno: 'Suno receives this prompt and any custom lyrics you supplied. Generated versions stay in your Suno library.',
  drawn: 'Required. The AI paints the music from this editable description.',
  code: 'The AI writes the code (Strudel, Tone.js, SuperCollider or Walzer) from this editable description. Walzer also has a demo song.',
};
const FIRST_STEP = STEP_IDS[0];
const DRAFT_TITLE = 'Untitled music draft';
const ACTIVE_DRAFT_KEY = 'portos.musicDesigner.activeDraft';

// Display-only summaries of the shipped meta-prompts in
// `server/services/musicDesigner.js`. The SERVER is the authority — an empty
// override sends no `template` and uses the complete shipped instruction.
const DESCRIBE_PLACEHOLDER = 'Rewrite the musical reference into a detailed, generation-oriented structured caption in English. Preserve explicit requirements and exclusions while developing genre and subgenres, emotional arc, imagery, sonics, production character, core instruments, and spatial feel. Describe approximate tempo, meter or time signature, rhythmic subdivision, and groove when they matter. Use exact BPM, key, scale, or time signature only when deliberately requested. State the vocal plan explicitly; for instrumental music, rule out vocals and name the lead melodic instrument. Treat the arrangement as a continuous section-by-section timeline with plausible entrances, exits, changes, and transitions. Keep lyric words out of the caption.';
const LYRICS_PLACEHOLDER = 'Write original, singable song lyrics that fit the musical description. Put every bracketed section tag alone on its own line, using useful tags such as [intro], [verse], [pre-chorus], [chorus], [post-chorus], [bridge], [instrumental], [solo], and [outro], with words beginning on the following line. Build enough sections for the intended song length. Keep tempo, meter, key, arrangement, and production instructions in the separate musical description.';


export default function MusicDesigner() {
  const navigate = useNavigate();
  const { id } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const mountedRef = useMounted();
  const requestedTrackId = searchParams.get('trackId') || '';
  // A demo link without a trackId is a scratch session: it never resumes (and
  // so never overwrites) the active draft. Saving a take creates a new track.
  const scratchDemo = !requestedTrackId && searchParams.get('demo') === '1';
  const renderEngine = ENGINE_IDS.includes(searchParams.get('engine')) ? searchParams.get('engine') : DEFAULT_ENGINE;
  const LlmEnginePanel = LLM_ENGINE_PANELS[renderEngine];

  // Wizard text — lifted here so MusicGenPanel (which never writes back to
  // prompt/lyrics) can be re-hosted under step 4 unchanged, and so edits
  // survive step navigation.
  const [concept, setConcept] = useState('');
  const [conceptGuidance, setConceptGuidance] = useState('');
  const [description, setDescription] = useState('');
  const [lyricsGuidance, setLyricsGuidance] = useState('');
  const [lyrics, setLyrics] = useState('');
  // What the last Describe / Write lyrics run sent the AI: the user's words
  // inside the designer's instructions and policy clause, as chips (#11317).
  const [describeSent, setDescribeSent] = useState(null);
  const [lyricsSent, setLyricsSent] = useState(null);
  const [title, setTitle] = useState('');
  const [trackId, setTrackId] = useState('');
  const [draftLoading, setDraftLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  const sessionRef = useRef(0);
  const canonicalTrackRef = useRef(null);
  const setSearchParamsRef = useRef(setSearchParams);
  const draftRef = useRef(null);
  const draftSaveTailRef = useRef(Promise.resolve());

  // Meta-prompt overrides. Blank = "use the shipped default" (resolved
  // server-side), which is exactly what "Reset to default" restores.
  const [describeTemplate, setDescribeTemplate] = useState('');
  const [lyricsTemplate, setLyricsTemplate] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [effort, setEffort] = useState('');
  const [describing, setDescribing] = useState(false);
  const [writing, setWriting] = useState(false);
  // Saved provider pin, parked until the provider list loads — the hook
  // auto-selects a default when its list arrives, so applying immediately would
  // race that load (same pattern as ChiptunePanel).
  const [savedPin, setSavedPin] = useState(null);

  const stepFromUrl = STEP_IDS.includes(id) ? id : FIRST_STEP;

  useLayoutEffect(() => {
    setSearchParamsRef.current = setSearchParams;
  }, [setSearchParams]);

  const replaceDraftId = (id) => {
    canonicalTrackRef.current = { id, reloadKey };
    setSearchParamsRef.current((params) => {
      const next = new URLSearchParams(params);
      next.set('trackId', id);
      if (next.get('engine') === 'suno') {
        // The Suno panel captures the callback on mount; never re-add its code
        // from the router's earlier location when canonicalizing a track link.
        for (const key of ['code', 'state', 'error', 'error_description', 'error_uri', 'iss', 'scope']) next.delete(key);
      }
      return next;
    }, { replace: true });
  };

  // Reset the editing session before the new URL can show the previous track's
  // fields. Step and engine changes within a track keep the same session.
  useLayoutEffect(() => {
    const canonicalTrack = canonicalTrackRef.current;
    canonicalTrackRef.current = null;
    if (canonicalTrack?.id === requestedTrackId && canonicalTrack.reloadKey === reloadKey) return;

    sessionRef.current += 1;
    const draft = { id: '', creation: null };
    draftRef.current = draft;
    let cancelled = false;
    setDraftLoading(true);
    setLoadError(null);
    setTrackId('');
    setConcept('');
    setConceptGuidance('');
    setDescription('');
    setLyricsGuidance('');
    setLyrics('');
    setDescribeSent(null);
    setLyricsSent(null);
    setTitle('');
    setDescribing(false);
    setWriting(false);

    const hydrateDraft = (track) => {
      draft.id = track.id;
      setTrackId(track.id);
      if (track.title === DRAFT_TITLE) safeWriteStorage(ACTIVE_DRAFT_KEY, track.id);
      else if (safeReadStorage(ACTIVE_DRAFT_KEY) === track.id) safeRemoveStorage(ACTIVE_DRAFT_KEY);
      setConcept(track.concept || '');
      setDescription(track.prompt || '');
      setLyrics(track.lyrics || '');
      setTitle(track.title === DRAFT_TITLE ? '' : (track.title || ''));
      setDraftLoading(false);
      if (!requestedTrackId) replaceDraftId(track.id);
    };

    const storedDraftId = requestedTrackId || (scratchDemo ? '' : safeReadStorage(ACTIVE_DRAFT_KEY));
    const loadDraft = async () => {
      if (cancelled) return;
      if (storedDraftId) {
        const read = await getTrack(storedDraftId, { silent: true }).then(
          (track) => ({ track }),
          (error) => ({ error }),
        );
        if (cancelled) return;
        if (read.track) {
          hydrateDraft(read.track);
          return;
        }
        const notFound = !read.error || read.error.status === 404;
        // A missing resume hint can be replaced. An explicit link keeps its id.
        if (!notFound || requestedTrackId) {
          setLoadError({ notFound, error: read.error });
          setDraftLoading(false);
          return;
        }
        safeRemoveStorage(ACTIVE_DRAFT_KEY);
      }

      setDraftLoading(false);
    };
    // Let discarded Strict Mode setups cancel before reading a stored track.
    queueMicrotask(loadDraft);
    return () => { cancelled = true; };
  }, [requestedTrackId, reloadKey]);

  const {
    providers, selectedProviderId, selectedModel, availableModels,
    setSelectedProviderId, setSelectedModel, loading: providersLoading,
  } = useProviderModels({ silent: true, withEffort: true });

  // Load saved prefs once. Templates apply immediately; the provider pin waits
  // for the provider list.
  useEffect(() => {
    getSettings({ silent: true }).then((settings) => {
      if (!mountedRef.current) return;
      const saved = settings?.music?.designer || {};
      if (saved.describeTemplate) setDescribeTemplate(saved.describeTemplate);
      if (saved.lyricsTemplate) setLyricsTemplate(saved.lyricsTemplate);
      if (saved.providerId) {
        setSavedPin({ providerId: saved.providerId, model: saved.model || '', effort: saved.effort || '' });
      } else if (saved.effort) {
        setEffort(saved.effort);
      }
    }).catch(() => {});
  }, []);

  // Apply the saved pin once providers are loaded. A stale saved provider id
  // degrades to the hook's own default selection; a stale saved MODEL is
  // skipped too — the select doesn't render unmatched values, so applying it
  // would send a model the provider no longer has while showing another.
  useEffect(() => {
    if (!savedPin || providersLoading || !providers.length) return;
    const provider = providers.find((p) => p.id === savedPin.providerId);
    if (provider) {
      setSelectedProviderId(savedPin.providerId);
      const models = (provider.models?.length ? provider.models : [provider.defaultModel])
        .map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
      if (savedPin.model && models.includes(savedPin.model)) setSelectedModel(savedPin.model);
      if (savedPin.effort) setEffort(savedPin.effort);
    }
    setSavedPin(null); // apply once
  }, [savedPin, providersLoading, providers, setSelectedProviderId, setSelectedModel]);

  // The server merges into the stored `music.designer`, so saving one template
  // cannot drop the other or the Chiptune panel's prefs, even after a failed load.
  const persistDesignerPrefs = (patch) => {
    patchSettingsSlice('music.designer', patch, { silent: true }).catch((err) => toast.error(err?.message || 'Could not save Music Designer preferences'));
  };

  const ensureDraft = () => {
    const draft = draftRef.current;
    if (draft.id) return Promise.resolve(draft.id);
    draft.creation ??= createTrack({ title: DRAFT_TITLE }, { silent: true }).then((created) => {
      if (!created?.id) throw new Error('The server did not return a track ID');
      draft.id = created.id;
      if (mountedRef.current && draftRef.current === draft) {
        setTrackId(draft.id);
        safeWriteStorage(ACTIVE_DRAFT_KEY, draft.id);
        replaceDraftId(draft.id);
      }
      return draft.id;
    }).catch((error) => {
      if (mountedRef.current && draftRef.current === draft) {
        toast.error(error?.message || 'Could not create a music draft');
      }
      return null;
    }).finally(() => { draft.creation = null; });
    return draft.creation;
  };

  const saveDraft = (patch) => {
    const draft = draftRef.current;
    if (!draft.id && !draft.creation && Object.values(patch).every((value) => !value.trim())) {
      return Promise.resolve(null);
    }
    const pendingTrack = ensureDraft();
    const titleChanged = Object.hasOwn(patch, 'title');
    draftSaveTailRef.current = draftSaveTailRef.current.then(async () => {
      const id = await pendingTrack;
      if (!id) return null;
      const changes = titleChanged ? { ...patch, title: patch.title || DRAFT_TITLE } : patch;
      const saved = await updateTrack(id, changes, { silent: true });
      if (saved && titleChanged && mountedRef.current && draftRef.current === draft) {
        if (changes.title === DRAFT_TITLE) safeWriteStorage(ACTIVE_DRAFT_KEY, id);
        else if (safeReadStorage(ACTIVE_DRAFT_KEY) === id) safeRemoveStorage(ACTIVE_DRAFT_KEY);
      }
      return saved;
    }).catch((err) => {
      if (mountedRef.current && draftRef.current === draft) toast.error(err?.message || 'Could not save the music draft');
      return null;
    });
    return draftSaveTailRef.current;
  };

  // Save the first authored input right away. Once the draft exists, normal
  // text edits still save on blur.
  const editDraft = (setValue, field, value) => {
    setValue(value);
    if (!draftRef.current.id) saveDraft({ [field]: field === 'title' ? value.trim() : value });
  };

  // Step changes keep the query (the draft's trackId and the render engine).
  const goTo = (stepId) => {
    const params = new URLSearchParams(searchParams);
    if (draftRef.current.id) params.set('trackId', draftRef.current.id);
    const query = params.toString();
    navigate(`/music/generate/${stepId}${query ? `?${query}` : ''}`);
  };

  const setRenderEngine = (engineId) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (engineId === DEFAULT_ENGINE || !ENGINE_IDS.includes(engineId)) next.delete('engine');
      else next.set('engine', engineId);
      return next;
    }, { replace: true });
  };

  // The demo link loads the song once; drop `demo` so a reload keeps edits.
  const clearDemoParam = () => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('demo');
      return next;
    }, { replace: true });
  };

  const runDescribe = async ({ advance }) => {
    if (!concept.trim()) { toast.error('Describe the vibe (or name a reference) first'); return; }
    const session = sessionRef.current;
    const isCurrent = () => mountedRef.current && sessionRef.current === session;
    setDescribing(true);
    saveDraft({ concept });
    const id = draftRef.current.id || await ensureDraft();
    if (!isCurrent()) return;
    if (!id) {
      setDescribing(false);
      return;
    }
    const res = await describeMusic({
      concept,
      guidance: conceptGuidance || undefined,
      template: describeTemplate.trim() ? describeTemplate : undefined,
      providerId: selectedProviderId || undefined,
      model: selectedModel || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => {
      if (isCurrent()) toast.error(err?.message || 'Could not describe the music');
      return null;
    });
    if (!isCurrent()) return;
    setDescribing(false);
    if (!res?.description) return;
    saveDraft({ concept, prompt: res.description });
    setDescription(res.description);
    setDescribeSent(typeof res.sentPrompt === 'string' ? { sentPrompt: res.sentPrompt, additions: res.promptAdditions || [] } : null);
    persistDesignerPrefs({ providerId: selectedProviderId || '', model: selectedModel || '', effort: effort || '' });
    if (advance) goTo('description');
  };

  const runLyrics = async () => {
    if (!description.trim()) { toast.error('Write the musical description first'); return; }
    const session = sessionRef.current;
    const isCurrent = () => mountedRef.current && sessionRef.current === session;
    setWriting(true);
    saveDraft({ prompt: description });
    const id = draftRef.current.id || await ensureDraft();
    if (!isCurrent()) return;
    if (!id) {
      setWriting(false);
      return;
    }
    const res = await generateLyrics({
      description,
      guidance: lyricsGuidance || undefined,
      template: lyricsTemplate.trim() ? lyricsTemplate : undefined,
      providerId: selectedProviderId || undefined,
      model: selectedModel || undefined,
      effort: effort || undefined,
    }, { silent: true }).catch((err) => {
      if (isCurrent()) toast.error(err?.message || 'Could not write the lyrics');
      return null;
    });
    if (!isCurrent()) return;
    setWriting(false);
    if (!res?.lyrics) return;
    saveDraft({ lyrics: res.lyrics });
    setLyrics(res.lyrics);
    setLyricsSent(typeof res.sentPrompt === 'string' ? { sentPrompt: res.sentPrompt, additions: res.promptAdditions || [] } : null);
    persistDesignerPrefs({ providerId: selectedProviderId || '', model: selectedModel || '', effort: effort || '' });
  };

  const openTrack = (track) => navigate(`/music/tracks/${encodeURIComponent(track.id)}`);

  const busy = describing || writing;
  const draftReady = !draftLoading && !loadError;

  const providerPicker = (
    <ProviderModelSelector
      providers={providers}
      selectedProviderId={selectedProviderId}
      selectedModel={selectedModel}
      availableModels={availableModels}
      onProviderChange={(pid) => { setSelectedProviderId(pid); setEffort(''); }}
      onModelChange={setSelectedModel}
      effort={effort}
      onEffortChange={setEffort}
      disabled={busy || providersLoading || !draftReady}
      layout="stacked"
    />
  );

  // Unknown step → the first step, rather than an empty shell (mirrors the tab
  // fallback in pages/Music.jsx). Declared after the hooks so the hook order is
  // stable across the redirect render.
  const step = id || FIRST_STEP;
  if (!STEP_IDS.includes(step)) return <Navigate to={`/music/generate/${FIRST_STEP}`} replace />;

  const retryDraft = () => setReloadKey((k) => k + 1);
  const startNewTrack = () => {
    safeRemoveStorage(ACTIVE_DRAFT_KEY);
    navigate(`/music/generate/${stepFromUrl}`, { replace: true });
  };
  const loadFailed = loadError && (
    loadError.notFound ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-port-border bg-port-card px-3 py-2 text-sm text-gray-300">
        <span>Track not found.</span>
        <button type="button" onClick={startNewTrack} className={GHOST_BTN}>Start a new track</button>
      </div>
    ) : (
      <ListLoadError what="this track" error={loadError.error} onRetry={retryDraft} />
    )
  );

  return (
    <section className="max-w-4xl space-y-4">
      <div>
        <h2 className="text-lg font-semibold text-white">Design a tune</h2>
        <p className="text-sm text-gray-400">
          Start from a reference or a vibe. AI drafts a structured musical caption and optional lyrics — you edit both before anything is rendered.
        </p>
      </div>

      {loadFailed || (<>
      <TabPills
        tabs={STEPS}
        activeTab={step}
        onChange={goTo}
        mobileCompact
        ariaLabel="Music designer steps"
      />

      {step === 'concept' && (
        <div className="space-y-4">
          <label htmlFor="music-designer-concept" className="block">
            <span className={LABEL_CLASS}>What do you want to hear?</span>
            <textarea
              id="music-designer-concept"
              value={concept}
              onChange={(event) => editDraft(setConcept, 'concept', event.target.value)}
              onBlur={() => saveDraft({ concept })}
              disabled={draftLoading}
              rows={3}
              placeholder="A cross between a rain-soaked downtempo instrumental and a late-night synth ballad…"
              className={FIELD_CLASS}
            />
          </label>

          <label htmlFor="music-designer-concept-guidance" className="block">
            <span className={LABEL_CLASS}>Extra guidance (optional)</span>
            <input
              id="music-designer-concept-guidance"
              value={conceptGuidance}
              onChange={(event) => setConceptGuidance(event.target.value)}
              disabled={draftLoading}
              placeholder="90–96 BPM, 6/8 meter, D minor, instrumental only with a cello lead…"
              className={FIELD_CLASS}
            />
          </label>

          <div className="rounded border border-port-border bg-port-bg/60 p-3">
            <span className={LABEL_CLASS}>AI provider</span>
            {providerPicker}
          </div>

          <div className="rounded border border-port-border bg-port-bg/60">
            <button
              type="button"
              onClick={() => setAdvancedOpen((open) => !open)}
              aria-expanded={advancedOpen}
              className="flex w-full items-center justify-between gap-2 px-3 py-2 text-xs font-medium text-gray-300 hover:text-white min-h-[40px]"
            >
              <span>Advanced — meta-prompts</span>
              {advancedOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
            {advancedOpen && (
              <div className="space-y-3 border-t border-port-border p-3">
                <p className="text-xs text-gray-500">
                  Leave a field blank to use the complete shipped instruction summarized by its placeholder.
                </p>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="music-designer-describe-template" className={LABEL_CLASS}>Description instruction</label>
                    <button
                      type="button"
                      onClick={() => { setDescribeTemplate(''); persistDesignerPrefs({ describeTemplate: '' }); }}
                      disabled={!describeTemplate}
                      className="text-xs text-port-accent hover:underline disabled:opacity-40 min-h-[32px]"
                    >
                      Reset to default
                    </button>
                  </div>
                  <textarea
                    id="music-designer-describe-template"
                    value={describeTemplate}
                    onChange={(event) => setDescribeTemplate(event.target.value)}
                    onBlur={() => persistDesignerPrefs({ describeTemplate })}
                    rows={4}
                    placeholder={DESCRIBE_PLACEHOLDER}
                    className={FIELD_CLASS}
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="music-designer-lyrics-template" className={LABEL_CLASS}>Lyrics instruction</label>
                    <button
                      type="button"
                      onClick={() => { setLyricsTemplate(''); persistDesignerPrefs({ lyricsTemplate: '' }); }}
                      disabled={!lyricsTemplate}
                      className="text-xs text-port-accent hover:underline disabled:opacity-40 min-h-[32px]"
                    >
                      Reset to default
                    </button>
                  </div>
                  <textarea
                    id="music-designer-lyrics-template"
                    value={lyricsTemplate}
                    onChange={(event) => setLyricsTemplate(event.target.value)}
                    onBlur={() => persistDesignerPrefs({ lyricsTemplate })}
                    rows={4}
                    placeholder={LYRICS_PLACEHOLDER}
                    className={FIELD_CLASS}
                  />
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => runDescribe({ advance: true })}
              disabled={busy || !draftReady || !concept.trim()}
              className={PRIMARY_BTN}
            >
              {describing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              <span>{describing ? 'Describing…' : 'Describe it'}</span>
            </button>
            {description.trim() && (
              <button type="button" onClick={() => goTo('description')} disabled={busy} className={GHOST_BTN}>
                Keep my description
              </button>
            )}
          </div>
        </div>
      )}

      {step === 'description' && (
        <div className="space-y-4">
          <label htmlFor="music-designer-description" className="block">
            <span className={LABEL_CLASS}>Music description</span>
            <textarea
              id="music-designer-description"
              value={description}
              onChange={(event) => editDraft(setDescription, 'prompt', event.target.value)}
              onBlur={() => saveDraft({ prompt: description })}
              disabled={draftLoading}
              rows={8}
              placeholder={'Global Metadata\nBasic Attributes: 92 BPM, 6/8 meter, warm instrumental soul…\n\nVocal Details\nInstrumental only; the Rhodes carries the lead melody…\n\nArrangement\nIntro: sparse keys enter first…'}
              className={FIELD_CLASS}
            />
          </label>
          {describeSent && (
            <div className="text-xs">
              <span className="block mb-1 text-gray-500">Last sent to the AI</span>
              <SentPromptPanel sentPrompt={describeSent.sentPrompt} additions={describeSent.additions} />
            </div>
          )}
          <div className="rounded border border-port-border bg-port-bg/60 p-3 text-xs text-gray-400">
            <p className="mb-2 font-medium text-gray-300">MiniMax structured caption</p>
            <ul className="list-disc space-y-1 pl-4">
              <li><span className="text-gray-300">Global Metadata</span> — genre, tempo/BPM, meter or time signature, groove, emotional arc, imagery, and mix profile.</li>
              <li><span className="text-gray-300">Vocal Details</span> — explicit vocal performance, or “instrumental” plus the lead melodic instrument or texture.</li>
              <li><span className="text-gray-300">Arrangement</span> — a section-by-section timeline of entrances, exits, transitions, texture, and energy.</li>
            </ul>
            <p className="mt-2 text-gray-500">Use exact BPM, key, scale, or meter only when you mean it. This entire caption conditions the render.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => runDescribe({ advance: false })}
              disabled={busy || !draftReady || !concept.trim()}
              className={GHOST_BTN}
            >
              {describing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
              <span>{describing ? 'Regenerating…' : 'Regenerate'}</span>
            </button>
            <button
              type="button"
              onClick={() => goTo('lyrics')}
              disabled={busy || !draftReady || !description.trim()}
              className={PRIMARY_BTN}
            >
              Next: lyrics
            </button>
          </div>
        </div>
      )}

      {step === 'lyrics' && (
        <div className="space-y-4">
          <p className="text-sm text-gray-400">
            Lyrics are optional — leave them blank for an instrumental.
          </p>
          <label htmlFor="music-designer-lyrics-guidance" className="block">
            <span className={LABEL_CLASS}>Lyric guidance (optional)</span>
            <input
              id="music-designer-lyrics-guidance"
              value={lyricsGuidance}
              onChange={(event) => setLyricsGuidance(event.target.value)}
              disabled={draftLoading}
              placeholder="Make the chorus about leaving a city at dawn…"
              className={FIELD_CLASS}
            />
          </label>
          <div className="rounded border border-port-border bg-port-bg/60 p-3">
            <span className={LABEL_CLASS}>AI provider</span>
            {providerPicker}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={runLyrics}
              disabled={busy || !draftReady || !description.trim()}
              className={PRIMARY_BTN}
            >
              {writing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              <span>{writing ? 'Writing lyrics…' : (lyrics.trim() ? 'Rewrite lyrics' : 'Generate lyrics')}</span>
            </button>
            {lyrics.trim() && (
              <button type="button" onClick={() => { setLyrics(''); saveDraft({ lyrics: '' }); }} disabled={busy} className={GHOST_BTN}>
                Clear lyrics
              </button>
            )}
          </div>
          <label htmlFor="music-designer-lyrics" className="block">
            <span className={LABEL_CLASS}>Lyrics</span>
            <textarea
              id="music-designer-lyrics"
              value={lyrics}
              onChange={(event) => editDraft(setLyrics, 'lyrics', event.target.value)}
              onBlur={() => saveDraft({ lyrics })}
              disabled={draftLoading}
              rows={10}
              placeholder={'[verse]\n…\n[chorus]\n…'}
              className={`${FIELD_CLASS} font-mono`}
            />
          </label>
          {lyricsSent && (
            <div className="text-xs">
              <span className="block mb-1 text-gray-500">Last sent to the AI</span>
              <SentPromptPanel sentPrompt={lyricsSent.sentPrompt} additions={lyricsSent.additions} />
            </div>
          )}
          <button type="button" onClick={() => { saveDraft({ prompt: description, lyrics }); goTo('render'); }} disabled={busy || !draftReady} className={PRIMARY_BTN}>
            {lyrics.trim() ? 'Next: render' : 'Continue without lyrics'}
          </button>
          {!lyrics.trim() && (
            <p className="text-xs text-gray-500">
              On the render step, enable Instrumental only to prohibit wordless or background vocals too.
            </p>
          )}
          <details className="rounded border border-port-border bg-port-bg/60 p-3 text-xs text-gray-400">
            <summary className="cursor-pointer font-medium text-gray-300">Manual composition structure</summary>
            <div className="pt-2">
              <p className="mb-2">Put one section tag on its own line, then begin its singable words on the next line. A useful arc is: intro → verse → pre-chorus → chorus → verse 2 → chorus → bridge → final chorus → outro.</p>
              <ul className="mb-3 list-disc space-y-1 pl-4">
                <li>Use 4–8 short lines for a verse and 2–4 lines for a pre-chorus or bridge.</li>
                <li>Give the chorus a repeated hook; repeat the tag when the chorus returns.</li>
                <li>Use tags such as <code className="text-gray-300">[instrumental]</code> and <code className="text-gray-300">[solo]</code> for wordless sections; keep tempo, meter, and production direction in the description.</li>
                <li>Include enough sections for the intended duration—MiniMax can end early when the lyric structure runs out.</li>
              </ul>
              <pre className="overflow-x-auto rounded bg-port-bg p-2 font-mono text-[11px] text-gray-300">{`[verse]\nShort image, short line\nA second line to sing\n\n[pre-chorus]\nBuild the thought\nTurn toward the hook\n\n[chorus]\nA repeatable hook\nA repeatable hook`}</pre>
            </div>
          </details>
        </div>
      )}

      {step === 'render' && (
        <div className="space-y-4">
          <TabPills
            tabs={RENDER_ENGINES}
            activeTab={renderEngine}
            onChange={setRenderEngine}
            variant="pills"
            size="sm"
            mobileCompact
            ariaLabel="Render engine"
          />
          <label htmlFor="music-designer-render-prompt" className="block">
            <span className={LABEL_CLASS}>Prompt for this render</span>
            <textarea
              id="music-designer-render-prompt"
              value={description}
              onChange={(event) => editDraft(setDescription, 'prompt', event.target.value)}
              onBlur={() => saveDraft({ prompt: description })}
              disabled={draftLoading}
              rows={6}
              placeholder={'Describe the sound, arrangement, vocals, instruments, mood, and production direction…'}
              aria-describedby="music-designer-render-prompt-hint"
              className={FIELD_CLASS}
            />
            <span id="music-designer-render-prompt-hint" className="mt-1 block text-xs text-gray-500">
              {PROMPT_HINTS[renderEngine]}
            </span>
          </label>
          <label htmlFor="music-designer-title" className="block">
            <span className={LABEL_CLASS}>Title (optional)</span>
            <input
              id="music-designer-title"
              value={title}
              onChange={(event) => editDraft(setTitle, 'title', event.target.value)}
              onBlur={() => saveDraft({ title: title.trim() })}
              disabled={!draftReady}
              maxLength={200}
              placeholder="Derived from the prompt if left blank"
              className={FIELD_CLASS}
            />
          </label>
          {renderEngine === 'suno' && (
            <SunoMcpPanel key={sessionRef.current} title={title} prompt={description} lyrics={lyrics} disabled={busy || !draftReady} />
          )}
          {draftReady && renderEngine !== 'suno' && (LlmEnginePanel ? (
            <LlmEnginePanel
              key={sessionRef.current}
              trackId={trackId}
              resolveTrackId={ensureDraft}
              disabled={busy}
              description={description}
              lyrics={lyrics}
              title={title}
              providerId={selectedProviderId}
              model={selectedModel}
              effort={effort}
              providerPicker={providerPicker}
              onRendered={openTrack}
              {...(renderEngine === 'code' ? {
                initialLanguage: searchParams.get('lang'),
                loadDemo: searchParams.get('demo') === '1',
                onDemoLoaded: clearDemoParam,
              } : {})}
            />
          ) : (
            <MusicGenPanel
              key={sessionRef.current}
              track={{ id: trackId }}
              resolveTrackId={ensureDraft}
              title={title}
              prompt={description}
              lyrics={lyrics}
              onGenerated={openTrack}
            />
          ))}
        </div>
      )}
      </>)}
    </section>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { AudioLines, Loader2, ArrowLeft, Check, SlidersHorizontal } from '../icons';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import { CaptionedAudio } from '../media/CaptionedMedia.jsx';
import useAsyncAction from '../../hooks/useAsyncAction';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import useMounted from '../../hooks/useMounted';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import { commitOnEnter } from '../../lib/a11yKeyboard';
import { listVoiceDesigns } from '../../services/apiCatalog';
import {
  setupVoiceStudio,
  cancelVoiceStudioSetup,
  unloadVoiceStudio,
  designStudioVoice,
  assignStudioVoice,
  renameStudioVoice,
} from '../../services/apiVoice';
import { formatCount } from '../../lib/formatters';

const DESCRIPTION_LIMIT = 2000;
const PREVIEW_TEXT_LIMIT = 400;

const fieldClass = 'w-full min-w-0 rounded border border-port-border bg-port-bg p-2 text-sm';
export const buttonClass = 'port-btn port-btn-primary gap-2';
const audioUrl = filename => `/data/${filename.split('/').map(encodeURIComponent).join('/')}`;

function voiceDesignDefaults({ character, source, design }) {
  return {
    label: source?.label ? `${source.label} variation` : design?.label || (character?.name ? `${character.name} voice` : ''),
    instructions: source?.inference?.instructions || design?.description || [character?.speechAccent, character?.speechPattern].filter(Boolean).join('. '),
    text: source?.sourceAssets?.[0]?.transcript || 'There is more to this story than we first imagined.',
    seed: source?.inference?.seed ?? 42,
    rate: source?.inference?.rate || 1,
    pitch: source?.inference?.pitchSemitones || 0,
    duration: source?.inference?.genSeconds || 4,
  };
}

function VoiceDesignForm({ character, source, design, ready, onCreated }) {
  const mounted = useMounted();
  const [defaults] = useState(() => voiceDesignDefaults({ character, source, design }));
  const [selectedDesignId, setSelectedDesignId] = useState(design?.id || '');
  const [selectedDesign, setSelectedDesign] = useState(design || null);
  const [designSearch, setDesignSearch] = useState('');
  const [designQuery, setDesignQuery] = useState('');
  const [scheduleDesignSearch] = useCancelableDebounce();
  const [label, setLabel] = useState(defaults.label);
  const [instructions, setInstructions] = useState(defaults.instructions);
  const [text, setText] = useState(defaults.text);
  const [seed, setSeed] = useState(defaults.seed);
  const [rate, setRate] = useState(defaults.rate);
  const [pitch, setPitch] = useState(defaults.pitch);
  const [duration, setDuration] = useState(defaults.duration);
  const fetchDesigns = useCallback(
    ({ cursor, signal }) => listVoiceDesigns({ q: designQuery, cursor }, { signal, silent: true }),
    [designQuery],
  );
  const savedDesigns = usePagedCollection(fetchDesigns);
  const { replaceFirst } = savedDesigns;
  useSocketEvent('voice-designs:changed', replaceFirst, { reconcile: replaceFirst });
  const designItems = savedDesigns.items;
  const pinnedDesign = selectedDesign || design;
  const designOptions = pinnedDesign && !designItems.some(item => item.id === pinnedDesign.id)
    ? [pinnedDesign, ...designItems]
    : designItems;
  const pickSavedDirection = id => {
    setSelectedDesignId(id);
    if (!id) {
      setSelectedDesign(null);
      return;
    }
    const picked = designOptions.find(item => item.id === id);
    if (!picked) return;
    setSelectedDesign(picked);
    setLabel(picked.label || '');
    setInstructions(picked.description || '');
  };
  const [generate, generating] = useAsyncAction(async () => {
    const result = await designStudioVoice({ label, instructions, text, seed, rate,
      pitchSemitones: pitch, genSeconds: duration }, { silent: true });
    if (mounted.current) onCreated(result.profile);
  });
  const overLimit = isTextOverLimit(instructions, DESCRIPTION_LIMIT) || isTextOverLimit(text, PREVIEW_TEXT_LIMIT);
  return <form className="space-y-4" onSubmit={event => { event.preventDefault(); if (!generating && !overLimit) generate(); }}>
    <h2 className="text-lg font-semibold">Design a character voice</h2>
    <p className="text-sm text-port-text-muted">AuK-Flash · local Apple Silicon. Describe timbre, accent, age, and delivery, then audition a short line. Each generation saves a new candidate in your library.</p>
    <fieldset disabled={generating} className="min-w-0 space-y-3">
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label htmlFor="voice-saved-direction" className="block text-sm">Load saved direction</label>
          <Link to="/catalog/voices" className="text-xs text-port-accent hover:underline">Manage in Catalog</Link>
        </div>
        <input
          id="voice-saved-direction-search"
          type="search"
          aria-label="Search saved directions"
          value={designSearch}
          maxLength={120}
          placeholder="Search saved directions…"
          onChange={event => {
            const raw = event.target.value;
            setDesignSearch(raw);
            const trimmed = raw.trim();
            scheduleDesignSearch(() => setDesignQuery(trimmed), 225);
          }}
          className={fieldClass}
        />
        <select
          id="voice-saved-direction"
          value={selectedDesignId}
          onChange={event => pickSavedDirection(event.target.value)}
          className={fieldClass}
        >
          <option value="">Choose a catalog direction...</option>
          {designOptions.map(item => (
            <option key={item.id} value={item.id}>{item.label}</option>
          ))}
        </select>
        {savedDesigns.error ? (
          <p role="status" className="text-xs text-port-text-muted">
            Saved directions unavailable.{' '}
            <button type="button" className="text-port-accent underline" onClick={savedDesigns.loadMore}>Retry</button>
          </p>
        ) : savedDesigns.loaded && !designItems.length && designQuery ? (
          <p className="text-xs text-port-text-muted">No matching saved directions.</p>
        ) : savedDesigns.hasMore && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-port-text-muted">
            {savedDesigns.total != null && (
              <span>Showing {formatCount(designItems.length)} of {formatCount(savedDesigns.total)}</span>
            )}
            <button
              type="button"
              className="text-port-accent underline disabled:opacity-50"
              disabled={savedDesigns.loading}
              onClick={savedDesigns.loadMore}
            >
              {savedDesigns.loading ? 'Loading directions…' : 'Load more directions'}
            </button>
          </div>
        )}
      </div>
      <div><label htmlFor="voice-label" className="block text-sm mb-1">Voice name</label>
        <input id="voice-label" required maxLength={160} value={label} onChange={event => setLabel(event.target.value)} className={fieldClass} /></div>
      <div><label htmlFor="voice-description" className="block text-sm mb-1">Timbre & character direction</label>
        <LimitedTextarea id="voice-description" required limit={DESCRIPTION_LIMIT} rows={3} value={instructions} onChange={event => setInstructions(event.target.value)}
          placeholder="Warm low alto, slightly raspy texture, rounded vowels, measured delivery…" className={fieldClass} /></div>
      <div><label htmlFor="voice-preview-text" className="block text-sm mb-1">Preview dialogue</label>
        <LimitedTextarea id="voice-preview-text" required limit={PREVIEW_TEXT_LIMIT} rows={2} value={text} onChange={event => setText(event.target.value)} className={fieldClass} /></div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12rem),1fr))] gap-3">
        <div><label htmlFor="voice-pitch" className="block text-sm">Pitch edit: {pitch} semitones</label>
          <input id="voice-pitch" type="range" min={-12} max={12} step={1} value={pitch} onChange={event => setPitch(Number(event.target.value))} className="w-full" /></div>
        <div><label htmlFor="voice-rate" className="block text-sm">Pace: {rate}×</label>
          <input id="voice-rate" type="range" min={0.5} max={2} step={0.1} value={rate} onChange={event => setRate(Number(event.target.value))} className="w-full" /></div>
        <div><label htmlFor="voice-seed" className="block text-sm mb-1">Variation seed</label>
          <input id="voice-seed" type="number" required min={0} max={2147483647} value={seed} onChange={event => setSeed(Number(event.target.value))} className={fieldClass} /></div>
        <div><label htmlFor="voice-duration" className="block text-sm mb-1">Base duration (seconds)</label>
          <input id="voice-duration" type="number" required min={2} max={6} step={0.5} value={duration} onChange={event => setDuration(Number(event.target.value))} className={fieldClass} /></div>
      </div>
      <p className="text-xs text-port-text-muted">Controls apply when you generate. Pace adjusts the target duration and pitch uses a second model edit. Keep the line short enough to fit. First generation also loads the model.</p>
    </fieldset>
    <button type="submit" disabled={overLimit || !ready || generating || !label.trim() || !instructions.trim() || !text.trim()} className={buttonClass}>
      {generating ? <Loader2 size={16} className="animate-spin" /> : <AudioLines size={16} />}
      {generating ? 'Generating voice preview…' : 'Generate & save preview'}
    </button>
    <p className="text-xs text-port-text-muted">Characters keep their current voice until you explicitly assign a candidate.</p>
  </form>;
}

function VoiceAssignment({ profile, universeId, character, onAssigned }) {
  const [assigned, setAssigned] = useState(false);
  const [enableInteractive, setEnableInteractive] = useState(false);
  const [assign, assigning] = useAsyncAction(async () => {
    const result = await assignStudioVoice(profile.id, { universeId, characterId: character.id, enableInteractive }, { silent: true });
    setAssigned(true);
    onAssigned(result.profile);
  });
  const available = profile.approval.status === 'approved' && ['auk', 'piper'].includes(profile.engine);
  return <div className="space-y-2 border-t border-port-border pt-4">
    {profile.engine === 'auk' && <label className="flex items-start gap-2 text-sm">
      <input type="checkbox" checked={enableInteractive} disabled={assigning || assigned} onChange={event => setEnableInteractive(event.target.checked)} />
      <span>Use this voice in FableLoom live conversations too. Replies wait for the complete audio; a cold model can take about a minute. This is buffered playback, not streaming.</span>
    </label>}
    <button type="button" disabled={!character || !available || assigning || assigned} onClick={assign} className={buttonClass}>
      {assigning ? <Loader2 size={16} className="animate-spin" /> : assigned ? <Check size={16} /> : null}
      {assigned ? `Assigned to ${character.name}` : character ? `Use for ${character.name}` : 'Choose a character to assign'}
    </button>
    <p className="text-xs text-port-text-muted">Assignment saves a local snapshot for this universe character. Series dialogue uses this character’s approved studio voice. FableLoom live conversations use it when you enable buffered playback above; otherwise the existing live voice fallback remains.</p>
    {!available && <p className="text-sm text-port-warning">This legacy voice is not available for assignment here. Create an AuK voice or use a Piper preset.</p>}
  </div>;
}

export function VoiceLibraryPanel({ library, profileId, context, onPick, docked }) {
  const profiles = library.items;
  const [filter, setFilter] = useState('');
  const needle = filter.trim().toLowerCase();
  const visible = needle
    ? profiles.filter(profile => `${profile.label || ''} ${profile.voiceId || ''} ${profile.engine || ''}`.toLowerCase().includes(needle))
    : profiles;
  return (
    <section aria-label="Voice library" className={docked ? 'min-w-0 space-y-2' : 'min-w-0 rounded border border-port-border p-3 space-y-2 @[760px]:col-start-1 @[760px]:row-start-1'}>
      {library.loading && <p role="status">Loading voice library…</p>}
      <h2 className="font-semibold">{docked ? 'Voices' : 'Library'} <span className="text-port-text-muted">({formatCount(library.total ?? profiles.length)})</span></h2>
      {(profiles.length >= 4 || filter) && (
        <input
          type="search"
          aria-label="Filter voices"
          placeholder="Filter voices…"
          value={filter}
          maxLength={120}
          onChange={e => setFilter(e.target.value)}
          className="vs-field !mt-0"
        />
      )}
      {!library.loading && !library.error && !profiles.length && <p className="text-sm text-port-text-muted">No voices yet. Save an output or design a character voice to keep it here.</p>}
      {profiles.length > 0 && !visible.length && <p className="text-xs text-port-text-muted">No loaded voices match “{filter.trim()}”.</p>}
      {visible.map(profile => <Link key={profile.id} to={`/voices/${encodeURIComponent(profile.id)}${context}`} onClick={onPick}
        aria-current={profile.id === profileId ? 'page' : undefined}
        className={`block rounded border p-3 break-words transition-colors ${profile.id === profileId ? 'border-port-accent bg-port-accent/10' : 'border-port-border hover:border-port-accent/50'}`}>
        <span className="block text-sm font-medium">{profile.label || profile.voiceId}</span>
        <span className="text-xs text-port-text-muted">{profile.engine === 'sample' ? 'Sample · Editable' : `${profile.engine} · ${profile.library ? 'Library voice' : 'Character snapshot'}`}</span>
      </Link>)}
      {(!docked || library.hasMore || library.error) && <InfiniteScrollFooter hasMore={library.hasMore} loading={library.loading} error={library.error} onLoadMore={library.loadMore} autoLoad={false} label="Load more voices" />}
    </section>
  );
}

export function VoiceProfilePanel({ selected, params, universeId, characterId, character, putProfile, onProfileChanged }) {
  const savedName = selected.label || selected.voiceId || '';
  const [name, setName] = useState(savedName);
  const [renameError, setRenameError] = useState('');
  useEffect(() => {
    setName(savedName);
    setRenameError('');
  }, [selected.id, savedName]);
  const [commitName, renaming] = useAsyncAction(async nextValue => {
    const clean = (nextValue ?? name).trim();
    if (!clean) {
      setName(savedName);
      return;
    }
    setName(clean);
    if (clean === savedName) return;
    setRenameError('');
    try {
      const result = await renameStudioVoice(selected.id, clean, { silent: true });
      if (onProfileChanged) onProfileChanged(result.profile);
      else putProfile();
    } catch (err) {
      setRenameError(err.message);
    }
  });
  const dirtyName = Boolean(name.trim() && name.trim() !== savedName);
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-0 flex-1 basis-40">
            <label htmlFor="profile-voice-name" className="vs-label">Voice name</label>
            <input
              id="profile-voice-name"
              className="vs-field"
              maxLength={160}
              value={name}
              disabled={renaming}
              onChange={e => setName(e.target.value)}
              onBlur={() => commitName(name)}
              onKeyDown={commitOnEnter}
            />
          </div>
          {dirtyName && (
            <button
              type="button"
              className="port-btn port-btn-primary min-h-9 gap-1.5"
              disabled={renaming}
              onMouseDown={e => e.preventDefault()}
              onClick={() => commitName(name)}
            >
              <Check size={14} /> {renaming ? 'Saving…' : 'Save name'}
            </button>
          )}
        </div>
        {renameError && <p role="alert" className="text-xs text-port-error">{renameError}</p>}
      </div>
      {selected.sourceAssets?.[0] && <div className="space-y-2">
        <CaptionedAudio
          controls
          preload="none"
          aria-label="Voice preview"
          className="w-full"
          src={audioUrl(`voice-profiles/${selected.id}/source/${selected.sourceAssets[0].filename}`)}
          mediaAlternativeLabel={selected.sourceAssets[0].transcript ? 'Voice preview for the reference transcript below' : undefined}
        />
        <p className="text-sm break-words">{selected.sourceAssets[0].transcript}</p>
        {selected.engine === 'auk' && <Link className="port-btn port-btn-tint" to={`/voices?${new URLSearchParams({ ...Object.fromEntries(params), base: selected.id })}`}>
          <SlidersHorizontal size={16} /> Edit this recording
        </Link>}
      </div>}
      {!selected.sourceAssets?.length && <p className="text-sm text-port-text-muted">This legacy profile has no saved reference preview.</p>}
      <p className="text-sm text-port-text-muted whitespace-pre-wrap break-words">{selected.inference?.instructions || 'Preset voice'}</p>
      <p className="text-xs text-port-text-muted">Seed {selected.inference?.seed} · Pitch {selected.inference?.pitchSemitones || 0} semitones · Preview pace {selected.inference?.rate || 1}×</p>
      <Link className="inline-flex text-sm text-port-accent" to={`/voices/new?${new URLSearchParams({ ...Object.fromEntries(params), from: selected.id })}`}>Adjust this voice as a new candidate</Link>
      <VoiceAssignment key={`${selected.id}:${universeId}:${characterId}`} profile={selected} universeId={universeId} character={character} onAssigned={putProfile} />
    </div>
  );
}

export function NewVoicePanel({ designId, design, newVoiceParams, universeId, universe, sourceDesign, characterId,
  variation, character, status, onCreated }) {
  if (designId && design.error) {
    return <p role="alert">Saved design unavailable. <Link to="/catalog/voices">Choose a voice design</Link> or <Link to={`/voices/new?${newVoiceParams}`}>start a blank voice</Link>.</p>;
  }
  if ((universeId && universe.loading) || (designId && !sourceDesign)) return <p>Loading voice direction…</p>;
  return <VoiceDesignForm key={`${universeId}:${characterId}:${variation?.id || sourceDesign?.id || ''}`}
    character={character} source={variation} design={sourceDesign}
    ready={status?.ready && !status.busy && status.state !== 'running'} onCreated={onCreated} />;
}

export function VoiceEnginePanel({ engine }) {
  const status = engine.data;
  const [setup, settingUp] = useAsyncAction(async () => {
    const result = await setupVoiceStudio({ silent: true });
    engine.updateData(current => ({ ...current, ...result }));
  });
  const [cancelSetup, cancelingSetup] = useAsyncAction(async () => {
    const result = await cancelVoiceStudioSetup({ silent: true });
    engine.updateData(result);
  });
  const [unload, unloading] = useAsyncAction(async () => {
    await unloadVoiceStudio({ silent: true });
    engine.updateData(current => ({ ...current, loaded: false }));
  });
  if (!status) return null;
  return (
    <section aria-label="Voice engine" className="rounded border border-port-border p-3 flex flex-wrap items-center gap-3">
      <div className="flex-1 min-w-0 text-sm">
        <strong>AuK-Flash</strong> · {status.state === 'running' ? status.stage : status.busy ? 'Rendering voice…' : status.ready ? 'Ready on this Mac' : 'Setup required'}
        {!status.supported && <p className="text-port-text-muted">Generation requires an Apple Silicon Mac. Saved voices remain browsable.</p>}
        {status.state === 'canceled' && <p role="status">{status.stage}</p>}
        {status.error && <p role="alert" className="text-port-error">{status.error}</p>}
        {!status.ready && status.supported && <p className="text-xs text-port-text-muted">Setup installs an isolated runtime and downloads/converts several GB of model weights. Allow at least 40 GB of free disk space. No speech is generated during setup.</p>}
      </div>
      {status.state === 'running' ?
        <button type="button" className={buttonClass} onClick={cancelSetup} disabled={settingUp || cancelingSetup}>{cancelingSetup ? 'Canceling setup…' : 'Cancel setup'}</button> :
        status.supported && !status.ready && <button type="button" className={buttonClass} onClick={setup} disabled={settingUp || cancelingSetup || status.busy}>Set up AuK locally</button>}
      {status.loaded && <button className="text-sm text-port-accent" onClick={unload} disabled={unloading || status.busy}>Unload model</button>}
    </section>
  );
}

export function VoiceCharacterTarget({ universeId, characterId, universes, universe, character, changeTarget }) {
  return (
    <section aria-label="Character assignment target" className="min-w-0 rounded border border-port-border p-3 space-y-2">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="min-w-0"><label htmlFor="voice-universe" className="block text-sm mb-1">Universe</label>
          <select id="voice-universe" value={universeId} onChange={event => changeTarget('universeId', event.target.value)} className={fieldClass}>
            <option value="">Choose a universe</option>{(universes.data || []).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
        <div className="min-w-0"><label htmlFor="voice-character" className="block text-sm mb-1">Character</label>
          <select id="voice-character" value={characterId} disabled={!universe.data} onChange={event => changeTarget('characterId', event.target.value)} className={fieldClass}>
            <option value="">Choose a character</option>{(universe.data?.characters || []).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
      </div>
      {(universes.error || universe.error) && <p role="alert" className="text-port-error">Unable to load character choices. <button type="button" className="underline" onClick={() => { if (universes.error) universes.refetch(); if (universe.error) universe.refetch(); }}>Retry</button></p>}
      {universeId && !universe.loading && characterId && !character && <p role="alert">This character is no longer available. Choose another character.</p>}
      {universeId && <Link className="inline-flex items-center gap-1 text-sm text-port-accent" to={`/universes/${encodeURIComponent(universeId)}?tab=cast`}><ArrowLeft size={14} /> Back to universe cast</Link>}
    </section>
  );
}

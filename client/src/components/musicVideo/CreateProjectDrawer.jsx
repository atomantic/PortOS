import { inputClass } from './controlClasses.js';
import { sortByLabel } from '../../lib/sortByLabel.js';
import MediaModePicker from './MediaModePicker.jsx';
import CharacterStyleSelect from './CharacterStyleSelect.jsx';
import { Bot, Clapperboard, Plus, Music, Sparkles, FileText, CheckCircle2 } from '../icons';
import { useEffect, useState } from 'react';
import ListLoadError from '../ui/ListLoadError';
import Drawer from '../Drawer.jsx';
import YoutubeImportControls from './YoutubeImportControls.jsx';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import AutomationBriefFields, { AUTOMATION_GUIDANCE_LIMIT } from './AutomationBriefFields.jsx';
import MoodBoardReferenceStrip from '../moodBoard/MoodBoardReferenceStrip.jsx';
import { trackSourceLabel } from '../../lib/trackProvenance.js';
import { formatDurationSec } from '../../lib/formatters.js';
import { trackOptionLabels } from '../../lib/trackOptionLabels.js';
import { universeStyleRefusal } from '../../../../server/lib/universe/universeVisualStyle.js';
import { getUniverse } from '../../services/apiUniverseBuilder.js';
import { onRadioGroupKeyDown } from '../../lib/a11yKeyboard.js';
import useTrackRecord from '../../hooks/useTrackRecord.js';
import StartFromIdea from '../threads/StartFromIdea.jsx';

const CONCEPT_LIMIT = 8000;

const MODES = [
  { id: 'autonomous', label: 'Autopilot', icon: Bot, hint: 'Seed it, pick tools and a budget, let the agent churn' },
  { id: 'director', label: 'Director', icon: Clapperboard, hint: 'Build the scene board by hand' },
];

/**
 * "New music video" drawer — track-first workflow:
 * 1. Select the music track (or import a Suno song or YouTube audio) — audio source for the video.
 * 2. Lyrics, concept, and style info are automatically read from the chosen track.
 * 3. Name, mode, character style, universe/moodboard, and brief settings.
 */
export default function CreateProjectDrawer({
  open,
  onClose,
  form,
  onFormChange,
  tracks,
  trackLibrary = null,
  universes = null,
  universeResource = null,
  trackName,
  youtube,
  onSubmit,
  submitting,
}) {
  const autopilot = form.mode === 'autonomous';
  const availableUniverses = universes ?? universeResource?.items ?? [];
  const [selectedUniverse, setSelectedUniverse] = useState(null);

  useEffect(() => {
    if (!form.universeId) { setSelectedUniverse(null); return undefined; }
    let active = true;
    getUniverse(form.universeId, { silent: true })
      .then((u) => { if (active) setSelectedUniverse(u); })
      .catch(() => { if (active) setSelectedUniverse(null); });
    return () => { active = false; };
  }, [form.universeId]);

  const universeRefusal = selectedUniverse && selectedUniverse.id === form.universeId
    ? universeStyleRefusal(selectedUniverse)
    : null;
  const optionLabels = trackOptionLabels(tracks || []);
  const selectedTrack = (tracks || []).find((t) => t.id === form.trackId) || null;
  // The library rows are summaries; lyrics, concept, style prompt and take provenance come from the
  // chosen track's own record. A failed read never blocks creating the project.
  const record = useTrackRecord(form.trackId || null);
  const detail = record.track;
  const sourceLabel = trackSourceLabel(detail);

  const handleTrackChange = (trackId) => {
    const track = (tracks || []).find((t) => t.id === trackId);
    const patch = { trackId };
    if (track) {
      if (!form.name || (tracks || []).some((t) => t.title === form.name)) {
        if (track.title) patch.name = track.title;
      }
    }
    onFormChange(patch);
  };

  // The idea's own text becomes the concept, visible and editable before anything is created.
  const handleIdeaPick = ({ source, title, text }) => onFormChange({
    idea: { source, title }, concept: text || title, ...(!form.name.trim() || form.name === form.idea?.title ? { name: title.slice(0, 200) } : {}),
  });
  const tooLong = isTextOverLimit(form.automation?.guidance, AUTOMATION_GUIDANCE_LIMIT) || (form.idea && isTextOverLimit(form.concept, CONCEPT_LIMIT));

  const lineCount = detail?.lyrics
    ? detail.lyrics.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\[[^\]]*\]$/.test(l)).length
    : 0;

  return (
    <Drawer
      open={open}
      onClose={onClose}
      size="md"
      title="New music video"
      subtitle={autopilot ? 'Select your track, choose tools and a budget, and let the agent churn' : 'Select your music track to start creating'}
      closeOnEsc={false}
      closeOnBackdrop={false}
    >
      <StartFromIdea onPick={handleIdeaPick} picked={form.idea?.title} className="mb-4" />
      <form onSubmit={event => {
        if (tooLong) event.preventDefault();
        else onSubmit(event);
      }} className="space-y-4">
        {/* 1. Track selection — first element in the creation flow */}
        <div className="space-y-2 bg-port-bg/40 border border-port-border rounded-lg p-3">
          <label htmlFor="mv-track" className="block text-xs font-medium text-port-text">
            Track <span className="text-port-text-muted font-normal">(music audio source)</span>
          </label>
          <select
            id="mv-track"
            value={form.trackId}
            onChange={(e) => handleTrackChange(e.target.value)}
            disabled={youtube.createJob.active}
            className={`${inputClass} disabled:opacity-50`}
          >
            <option value="">— choose from music library —</option>
            {(tracks || []).map((t) => (
              <option key={t.id} value={t.id}>
                {optionLabels.get(t.id)}
              </option>
            ))}
          </select>
          {trackLibrary?.state === 'error' && (
            <ListLoadError what="the music library" error={trackLibrary.error} onRetry={trackLibrary.retry} />
          )}
          {trackLibrary?.state === 'ready' && !(tracks || []).length && (
            <p className="text-xs text-port-text-muted">No tracks in the music library yet — import one below.</p>
          )}

          <div>
            <span className="block text-xs text-port-text-muted mb-1">…or import a Suno song or YouTube audio</span>
            <div className="flex flex-wrap gap-1">
              <YoutubeImportControls
                id="mv-yt-create"
                url={youtube.createUrl}
                onUrlChange={(e) => youtube.setCreateUrl(e.target.value)}
                job={youtube.createJob}
                onStart={youtube.startCreate}
              />
            </div>
          </div>

          {form.trackId && !youtube.createJob.active && (
            <div className="mt-2 pt-2 border-t border-port-border/60 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-port-text flex items-center gap-1">
                  <Music size={13} className="text-port-accent" /> Track set: {trackName(form.trackId)}
                </span>
                {selectedTrack?.artist && (
                  <span className="text-port-text-muted">by {selectedTrack.artist}</span>
                )}
                {sourceLabel && (
                  <span className="px-1.5 py-0.5 rounded bg-port-border text-port-text-muted text-[10px]">
                    {sourceLabel}
                  </span>
                )}
                {selectedTrack?.durationSec && (
                  <span className="text-port-text-muted">({formatDurationSec(selectedTrack.durationSec)})</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-port-text-muted">
                {record.state === 'loading' ? (
                  <span className="text-port-text-muted">Loading lyrics…</span>
                ) : record.state === 'error' ? (
                  <span className="text-port-error" role="alert">Could not read this track's lyrics. You can still create the project.</span>
                ) : lineCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-port-success bg-port-success/10 px-1.5 py-0.5 rounded">
                    <CheckCircle2 size={11} /> {lineCount} lyric lines loaded
                  </span>
                ) : (
                  <span className="text-port-text-muted">No lyrics in track</span>
                )}
                {detail?.concept && (
                  <span className="inline-flex items-center gap-1 text-port-accent bg-port-accent/10 px-1.5 py-0.5 rounded">
                    <FileText size={11} /> Concept loaded
                  </span>
                )}
                {detail?.prompt && (
                  <span className="inline-flex items-center gap-1 text-port-accent bg-port-accent/10 px-1.5 py-0.5 rounded">
                    <Sparkles size={11} /> Style prompt loaded
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        {/* 2. Project Name */}
        <div>
          <MediaModePicker value={form.mediaMode} onChange={(mediaMode) => onFormChange({ mediaMode })} />
          <label htmlFor="mv-name" className="block text-xs text-port-text-muted mb-1">Name</label>
          <input
            id="mv-name"
            value={form.name}
            onChange={(e) => onFormChange({ name: e.target.value })}
            placeholder="Project name"
            maxLength={200}
            className={inputClass}
          />
        </div>

        {form.idea && (
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label htmlFor="mv-concept" className="min-w-0 text-xs text-port-text-muted">Concept, from your idea “{form.idea.title}”</label>
              <button type="button" onClick={() => onFormChange({ idea: null, concept: '' })}
                className="min-h-[44px] shrink-0 text-xs text-port-accent pointer-fine:min-h-0">Remove idea</button>
            </div>
            <LimitedTextarea id="mv-concept" rows={6} limit={CONCEPT_LIMIT} value={form.concept}
              onChange={(e) => onFormChange({ concept: e.target.value })} className={inputClass} />
          </div>
        )}

        {/* 3. Mode Selection */}
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Mode" onKeyDown={onRadioGroupKeyDown}>
          {MODES.map(({ id, label, icon: Icon, hint }, index) => {
            const selectedIndex = Math.max(0, MODES.findIndex((mode) => mode.id === form.mode));
            return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={form.mode === id}
              tabIndex={index === selectedIndex ? 0 : -1}
              onClick={() => onFormChange({ mode: id })}
              className={`text-left rounded border px-3 py-2 min-h-[44px] ${form.mode === id ? 'border-port-accent bg-port-accent/10' : 'border-port-border'}`}
            >
              <span className="flex items-center gap-1.5 text-sm font-medium"><Icon size={15} /> {label}</span>
              <span className="block text-xs text-port-text-muted">{hint}</span>
            </button>
            );
          })}
        </div>

        {/* 4. Character style, Universe & Mood Board */}
        <div className="grid grid-cols-1 gap-3">
          <CharacterStyleSelect id="mv-character-style" value={form.characterStyleId} onChange={(characterStyleId) => onFormChange({ characterStyleId })} />
          <div className="min-w-0">
            <label htmlFor="mv-universe" className="block text-xs text-port-text-muted mb-1">Universe</label>
            <select
              id="mv-universe"
              value={form.universeId}
              onChange={(e) => onFormChange({ universeId: e.target.value })}
              className={inputClass}
            >
              <option value="">{universeResource?.state === 'loading' || (universes === null && !universeResource) ? 'Loading…' : 'No universe'}</option>
              {sortByLabel(availableUniverses).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
            {universeRefusal && (
              <p className="text-xs text-port-error mt-1" role="alert">
                {universeRefusal.message}
              </p>
            )}
            {universeResource?.state === 'error' && (
              <ListLoadError
                what="universes"
                error={universeResource.error}
                onRetry={universeResource.retry}
                className="mt-2"
              />
            )}
          </div>
        </div>

        <MoodBoardReferenceStrip
          storageKey="mv-create"
          value={form.moodBoardId}
          onChange={(id) => onFormChange({ moodBoardId: id || '' })}
          newBoardName={form.name.trim()}
        />

        {/* 5. Autopilot Brief */}
        {autopilot && (
          <AutomationBriefFields
            idPrefix="mv-create"
            draft={form.automation}
            onChange={(patch) => onFormChange({ automation: { ...form.automation, ...patch } })}
          />
        )}

        {/* 6. Submit Button */}
        <button
          type="submit"
          disabled={youtube.createJob.active || submitting || !form.name.trim() || !!universeRefusal || tooLong}
          className="port-btn port-btn-primary w-full flex gap-1 min-h-[44px] pointer-fine:sm:min-h-0"
        >
          <Plus size={16} /> {submitting ? 'Creating…' : (autopilot ? 'Create autopilot project' : 'Create')}
        </button>
      </form>
    </Drawer>
  );
}

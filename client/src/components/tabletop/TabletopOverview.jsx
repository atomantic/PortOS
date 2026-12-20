/**
 * Game overview: the pitch, table facts (players, play time, age), theme and art style, plus the format
 * (board or card game), the image backend pin for component renders and the writer's model pin.
 *
 * One explicit Save for the text fields so a half-typed pitch is never
 * written; the two pins save the moment they change, like the Decks render bar.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useState } from 'react';
import useBaselineDraft from '../../hooks/useBaselineDraft';
import DeckLlmPinPicker from '../decks/DeckLlmPinPicker';
import useImageRenderSettings from '../../hooks/useImageRenderSettings';
import { RENDER_TARGET, modeLabel } from '../../lib/imageGenBackends';
import { TABLETOP_FORMAT_LABELS, TABLETOP_FORMATS, TABLETOP_LIMITS } from '../../lib/tabletop.js';
import { updateTabletopGame } from '../../services/apiTabletop.js';

const silent = { silent: true };
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
// Empty clears the field. Anything else must be a whole number the schema accepts.
const intOrNull = (v, max) => {
  if (v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : Number.NaN;
};

function draftFrom(game) {
  return {
    name: game.name,
    pitch: game.pitch,
    theme: game.theme,
    artStyle: game.artStyle,
    minPlayers: game.players.min ?? '',
    maxPlayers: game.players.max ?? '',
    playTimeMinutes: game.playTimeMinutes ?? '',
    minAge: game.minAge ?? '',
  };
}

export default function TabletopOverview({ game, mutate, onDirtyChange }) {
  const baseline = useMemo(() => draftFrom(game), [game]);
  const [draft, setDraft] = useBaselineDraft(baseline);
  const [saving, setSaving] = useState(false);
  const { imageCfg, backends } = useImageRenderSettings({ record: game, target: RENDER_TARGET.TABLETOP, needsInputImages: false });
  const dirty = Object.keys(baseline).some((key) => String(baseline[key]) !== String(draft[key]));
  useEffect(() => {
    onDirtyChange?.('overview', dirty);
    return () => onDirtyChange?.('overview', false);
  }, [dirty, onDirtyChange]);
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const minPlayers = intOrNull(draft.minPlayers, TABLETOP_LIMITS.PLAYERS_MAX);
  const maxPlayers = intOrNull(draft.maxPlayers, TABLETOP_LIMITS.PLAYERS_MAX);
  const playTimeMinutes = intOrNull(draft.playTimeMinutes, TABLETOP_LIMITS.PLAY_TIME_MAX);
  const minAge = intOrNull(draft.minAge, TABLETOP_LIMITS.AGE_MAX);
  const numbersInvalid = [minPlayers, maxPlayers, playTimeMinutes, minAge].some((n) => Number.isNaN(n));
  const playersInvalid = !Number.isNaN(minPlayers) && !Number.isNaN(maxPlayers)
    && minPlayers != null && maxPlayers != null && minPlayers > maxPlayers;

  const overLimit = isTextOverLimit(draft.pitch, TABLETOP_LIMITS.PITCH_MAX)
    || isTextOverLimit(draft.theme, TABLETOP_LIMITS.STYLE_MAX)
    || isTextOverLimit(draft.artStyle, TABLETOP_LIMITS.STYLE_MAX);
  const save = async (event) => {
    event.preventDefault();
    if (!draft.name.trim() || playersInvalid || numbersInvalid || overLimit) return;
    setSaving(true);
    const submitted = draft;
    const next = await mutate(() => updateTabletopGame(game.id, {
      name: draft.name.trim(),
      pitch: draft.pitch,
      theme: draft.theme,
      artStyle: draft.artStyle,
      players: { min: minPlayers, max: maxPlayers },
      playTimeMinutes,
      minAge,
    }, silent), 'Saved');
    setSaving(false);
    // Adopt the server's normalized values, unless the user kept typing mid-save.
    if (next) setDraft((d) => (d === submitted ? draftFrom(next) : d));
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <form onSubmit={save} className="space-y-4 rounded-xl border border-port-border bg-port-card p-4">
        <div>
          <label htmlFor="tabletop-name" className="mb-1 block text-xs text-gray-400">Name</label>
          <input id="tabletop-name" value={draft.name} onChange={set('name')} maxLength={TABLETOP_LIMITS.NAME_MAX} className={INPUT} />
        </div>
        <div>
          <label htmlFor="tabletop-pitch" className="mb-1 block text-xs text-gray-400">Pitch — what players do and why it is fun</label>
          <LimitedTextarea id="tabletop-pitch" value={draft.pitch} onChange={set('pitch')} limit={TABLETOP_LIMITS.PITCH_MAX} rows={4} className={INPUT} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="tabletop-min-players" className="mb-1 block text-xs text-gray-400">Min players</label>
            <input id="tabletop-min-players" type="number" min={1} max={TABLETOP_LIMITS.PLAYERS_MAX} value={draft.minPlayers} onChange={set('minPlayers')} className={INPUT} />
          </div>
          <div>
            <label htmlFor="tabletop-max-players" className="mb-1 block text-xs text-gray-400">Max players</label>
            <input id="tabletop-max-players" type="number" min={1} max={TABLETOP_LIMITS.PLAYERS_MAX} value={draft.maxPlayers} onChange={set('maxPlayers')} className={INPUT} />
          </div>
          <div>
            <label htmlFor="tabletop-play-time" className="mb-1 block text-xs text-gray-400">Play time (minutes)</label>
            <input id="tabletop-play-time" type="number" min={1} max={TABLETOP_LIMITS.PLAY_TIME_MAX} value={draft.playTimeMinutes} onChange={set('playTimeMinutes')} className={INPUT} />
          </div>
          <div>
            <label htmlFor="tabletop-min-age" className="mb-1 block text-xs text-gray-400">Minimum age</label>
            <input id="tabletop-min-age" type="number" min={1} max={TABLETOP_LIMITS.AGE_MAX} value={draft.minAge} onChange={set('minAge')} className={INPUT} />
          </div>
        </div>
        {playersInvalid ? <p className="text-xs text-port-error">Min players must not exceed max players.</p> : null}
        {numbersInvalid ? <p className="text-xs text-port-error">Players, play time and age must be whole numbers within their limits, or left blank.</p> : null}
        <div>
          <label htmlFor="tabletop-theme" className="mb-1 block text-xs text-gray-400">Theme and setting</label>
          <LimitedTextarea id="tabletop-theme" value={draft.theme} onChange={set('theme')} limit={TABLETOP_LIMITS.STYLE_MAX} rows={2} className={INPUT} />
        </div>
        <div>
          <label htmlFor="tabletop-art-style" className="mb-1 block text-xs text-gray-400">Art style — added to every component render</label>
          <LimitedTextarea id="tabletop-art-style" value={draft.artStyle} onChange={set('artStyle')} limit={TABLETOP_LIMITS.STYLE_MAX} rows={2} placeholder="Hand-painted gouache, muted sea blues and lantern oranges, bold clean shapes" className={INPUT} />
        </div>
        <button
          type="submit"
          disabled={!dirty || saving || !draft.name.trim() || playersInvalid || numbersInvalid || overLimit}
          className="port-btn port-btn-primary min-h-[44px]"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </form>

      <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="Format and generation settings">
        <h2 className="font-semibold text-white">Format and generation</h2>
        <div>
          <label htmlFor="tabletop-format" className="mb-1 block text-xs text-gray-400">Format — a card game has no board; its board is the play mat or table layout</label>
          <select
            id="tabletop-format"
            value={game.format}
            onChange={(e) => mutate(() => updateTabletopGame(game.id, { format: e.target.value }, silent), 'Format saved')}
            className={`${INPUT} sm:max-w-sm`}
          >
            {TABLETOP_FORMATS.map((f) => <option key={f} value={f}>{TABLETOP_FORMAT_LABELS[f]}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="tabletop-image-mode" className="mb-1 block text-xs text-gray-400">Image backend for component art</label>
          <select
            id="tabletop-image-mode"
            value={game.imageMode || ''}
            onChange={(e) => mutate(() => updateTabletopGame(game.id, { imageMode: e.target.value || null, imageModelId: null }, silent), 'Image backend saved')}
            className={`${INPUT} sm:max-w-sm`}
          >
            <option value="">Install default (Media Gen Settings → Defaults)</option>
            {backends.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}
          </select>
          {backends.length ? (
            <p className="mt-1 text-xs text-gray-500">Renders run on {modeLabel(imageCfg.mode)}{imageCfg.cloudModel ? ` · ${imageCfg.cloudModel}` : ''}.</p>
          ) : null}
        </div>
        <DeckLlmPinPicker
          label="Writer model"
          pin={game.writerLlm}
          onChange={(pin) => mutate(() => updateTabletopGame(game.id, { writerLlm: pin }, silent))}
        />
      </section>
    </div>
  );
}

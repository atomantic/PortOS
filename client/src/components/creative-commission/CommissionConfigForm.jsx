/**
 * Editable configuration form for a Creative Commission (#2657).
 *
 * The pure field sections of a commission's brief/schedule/generation/assignment,
 * shared by the index create drawer and the routed detail page. Run history +
 * render previews are rendered separately (see RenderHistory.jsx) so this stays a
 * config-only surface — the create drawer has no runs, and the detail page shows
 * renders in a dedicated gallery above the config.
 *
 * State lives in the PARENT (per the Drawer state-hoisting rule); this component
 * is fully controlled via `form` + `patchForm`.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useCallback, useEffect, useImperativeHandle, useMemo, useState } from 'react';
import ProviderModelSelector from '../ProviderModelSelector';
import IngredientPicker from '../IngredientPicker';
import ListLoadError from '../ui/ListLoadError';
import toast from '../ui/Toast';
import { Plus, X } from '../icons';
import { getCatalogIngredientCards } from '../../services/apiCatalog.js';
import { isProcessProvider } from '../../lib/providers/providerTypes';
import { supportsStrictToolFreeOneShot, supportsToolFreeOneShot } from '../../lib/providers/providerSelection.js';
import { getCommissionMusicMood, getSketchWriter } from '../../services/apiCreativeCommission.js';
import { isCompositeProviderId, parseProviderRef } from '../../lib/providers/providerRef';
import { getProviders } from '../../services/apiProviders.js';
import { Link } from '../../lib/router/index.js';
import { listImageModels, listVideoModels } from '../../services/apiImageVideo.js';
import { filmClipModelOptions } from '../../lib/filmClipLanes.js';
import { FAL_VIDEO_MODELS } from '../../lib/falVideoModels.js';
import { HIGGSFIELD_VIDEO_MODELS } from '../../lib/higgsfieldVideoModels.js';
import { RUNWAY_VIDEO_MODELS, runwayModelTakesText } from '../../lib/runwayVideoModels.js';
import { FAL_IMAGE_FAMILIES, GOOGLE_IMAGE_MODEL_OPTIONS, HIGGSFIELD_IMAGE_MODEL_OPTIONS, RUNWAY_IMAGE_MODELS } from '../../lib/imageGenModes.js';
import { COMMISSION_RENDER_MODEL_MAX, HOSTED_CHOSEN_SECONDS_MAX } from '../../../../server/lib/creative/creativeCommissionSpec.js';
import { destinationFor } from '../../../../server/lib/creative/commissionProduction.js';
import { videoFormatIssue } from '../../../../server/lib/video/videoFormats.js';
import UniverseMoodBoardPicker, { useStyleSourceLists } from '../media/UniverseMoodBoardPicker';
import CronSchedulePicker from '../CronSchedulePicker';
import useListResource from '../../hooks/useListResource.js';
import { boardIdFromChoice } from '../../lib/styleSourceChoice.js';
import useUserTimezone from '../../hooks/useUserTimezone.js';
import {
  inputCls, labelCls,
  ABILITY_OPTIONS, GENERATION_FIELDS_BY_ABILITY, qualityReach,
  renderFields, usesProduction, clipLengthLimit, MEDIA_SETTINGS_PATH, RENDER_BACKEND_AUTO,
  COMMISSION_NAME_MAX, COMMISSION_INTENT_MAX, COMMISSION_SEED_REFS_USED, COMMISSION_STYLE_SPEC_MAX, COMMISSION_BRIEF_TAG_MAX,
} from './commissionForm.js';
import CommissionBuilder from './CommissionBuilder.jsx';
import ProductionSubjects, { BoardSamples, useProductionCards } from './ProductionSubjects.jsx';
import SketchSetSection from './SketchSetSection.jsx';
import useRenderBackends from './useRenderBackends.js';
import useCommissionMusicEngine from './useCommissionMusicEngine.js';

// A limit without `seconds` only says something about the length.
const isOverLimit = (value, limit) => !!limit?.seconds && Number(value) > limit.seconds;

// Multi-line so the field reads as room for DIRECTION rather than a tagline.
const INTENT_PLACEHOLDER = `something surreal, dreamlike, unsettlingly beautiful

Describe the cause, not the effect: physics and emotion, not adjectives.
One causal beat per shot, in order. Diegetic audio only, no music.`;

export default function CommissionConfigForm({ form, patchForm, saving, onSave, onCancel, saveLabel = 'Save', showEnabled = false, saveRef, onValidationError }) {
  const userTimezone = useUserTimezone();
  const { generation } = form;
  const lists = useStyleSourceLists();
  const selected = useProductionCards(form.production);
  const chooseUniverse = id => {
    patchForm(['styleSource', 'universeId'], id);
    if (usesProduction(form)) patchForm(['production', 'fileInUniverse'], !!id);
  };
  const fields = renderFields(form);
  const models = useBackendModels(fields);
  const providers = useListResource(loadProviders);
  const videoModel = generation.videoMode === 'local' ? models.video.find((model) => model.id === generation.videoModelId) : null;
  const music = useCommissionMusicEngine(form);
  const tasteOn = form.targetAbility === 'music' && form.musicTaste.enabled;
  // The longest each length field may be, for what will make it.
  const limits = { targetDurationSeconds: generation.durationMode === 'auto' ? null : clipLengthLimit(videoModel, generation), lengthSeconds: music.limit };
  const save = () => {
    if (saving) return;
    if (isTextOverLimit(form.brief.intent, COMMISSION_INTENT_MAX)) {
      const message = `Brief intent must be at most ${COMMISSION_INTENT_MAX} characters`;
      onValidationError?.(message);
      toast.error(message);
      return;
    }
    const passed = Object.entries(limits).find(([key, limit]) => isOverLimit(generation[key], limit))?.[1];
    if (passed) {
      const message = `${passed.text} ${passed.advice}`;
      onValidationError?.(message);
      toast.error(message);
      return;
    }
    onSave();
  };
  // The route-exit dialog must use identical model-specific validation.
  useImperativeHandle(saveRef, () => ({ save }));
  const schedule = (
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Schedule</h3>
      <CronSchedulePicker
        value={form.schedule}
        valueShape="commission"
        timezone={form.schedule.timezone || userTimezone}
        onChange={(next) => patchForm(['schedule'], next)}
      />
    </section>
  );
  // Who processes this commission.
  const visualPlanner = usesProduction(form);
  const designs = visualPlanner && form.production.subjects.some(s => s.source !== 'existing');
  const writer = (
    <section id="commission-writer" tabIndex={-1} className="space-y-2 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">AI provider &amp; model</h3>
      <p className="text-xs text-port-text-muted">
        {form.sketchSet
          ? 'Which AI writes the ideas. It gets the text of the starting points, your taste and your reactions, and answers once without tools, so only providers that can do that are listed. By default a local model writes them, so none of that leaves this machine.'
          : visualPlanner
            ? 'Which AI writes the render prompts and settings. PortOS runs the render queue from the validated response, without giving the model any tools. Default uses a local model.'
            : 'Which AI writes the treatment and production plan each time this commission runs. Leave on the default to use your install’s configured Creative Director assignment.'}
      </p>
      {providers.error && <ListLoadError what="AI providers" error={providers.error} onRetry={providers.retry} />}
      <AssignmentPicker
        allProviders={providers.items}
        toolFree={!!form.sketchSet || visualPlanner}
        strictToolFree={visualPlanner}
        assignment={form.assignment}
        onChange={(next) => patchForm(['assignment'], next)}
        onEffortChange={(effort) => patchForm(['assignment', 'effort'], effort)}
      />
      {(form.sketchSet || visualPlanner) && !form.assignment.providerId && <LocalWriterNote />}
      {designs && (
        <div id="commission-design" tabIndex={-1} className="space-y-2 border-t border-port-border pt-3">
          <h4 className="text-sm font-medium text-port-text">Subject design</h4>
          <p className="text-xs text-port-text-muted">One extra AI call designs all new subjects before the render prompts are written.</p>
          <AssignmentPicker allProviders={providers.items} toolFree strictToolFree design assignment={form.design}
            onChange={next => patchForm(['design'], next)} onEffortChange={effort => patchForm(['design', 'effort'], effort)} />
        </div>
      )}
    </section>
  );

  return (
    <div className="@container space-y-5">
      {/* Identity */}
      <section className="space-y-3">
        <div>
          <label className={labelCls} htmlFor="commission-name">Name</label>
          <input
            id="commission-name"
            className={inputCls}
            value={form.name}
            maxLength={COMMISSION_NAME_MAX}
            onChange={(e) => patchForm(['name'], e.target.value)}
            placeholder="Nightly Surreal"
          />
        </div>
        {/* A saved commission has Pause and Resume for this. */}
        {showEnabled && (
          <label className="flex items-center gap-2 text-sm text-port-text">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => patchForm(['enabled'], e.target.checked)}
            />
            Enabled (fires on schedule)
          </label>
        )}
      </section>

      {/* Everything a set needs comes first; what follows is optional. */}
      {form.sketchSet && <>
        <SketchSetSection sketchSet={form.sketchSet} aspectRatio={form.generation.aspectRatio} patchForm={patchForm} />
        {writer}
        {schedule}
      </>}

      {!form.sketchSet && <CommissionBuilder chooseUniverse={chooseUniverse} form={form} patchForm={patchForm} lists={lists} models={models} cards={selected.cards} />}

      {/* Brief */}
      <section className="space-y-3 border-t border-port-border pt-4">
        <h3 className="text-sm font-semibold text-port-text">Brief</h3>
        <div>
          <label className={labelCls} htmlFor="commission-intent">{form.sketchSet ? 'Direction (optional)' : 'Intent'}</label>
          <LimitedTextarea
            id="commission-intent"
            className={`${inputCls} ${form.sketchSet ? 'min-h-[96px]' : 'min-h-[100px]'} leading-relaxed`}
            value={form.brief.intent}
            limit={COMMISSION_INTENT_MAX}
            onChange={(e) => patchForm(['brief', 'intent'], e.target.value)}
            placeholder={form.sketchSet ? 'Only things that could happen before breakfast' : INTENT_PLACEHOLDER}
          />
          <div className="flex items-start justify-between gap-3 mt-1">
            <p className="text-xs text-port-text-muted">
              {form.sketchSet
                ? 'Every sketch follows this, whatever it starts from.'
                : 'What to make, and the standing craft direction for how to make it.'}
            </p>
          </div>
        </div>
        <div className="grid grid-cols-1 @lg:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="commission-genre">Genre (optional)</label>
            <input
              id="commission-genre"
              className={inputCls}
              value={form.brief.genre}
              maxLength={COMMISSION_BRIEF_TAG_MAX}
              onChange={(e) => patchForm(['brief', 'genre'], e.target.value)}
              placeholder="surrealism"
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-style">Style notes (optional)</label>
            <input
              id="commission-style"
              className={inputCls}
              value={form.brief.styleSpec}
              maxLength={COMMISSION_STYLE_SPEC_MAX}
              onChange={(e) => patchForm(['brief', 'styleSpec'], e.target.value)}
              placeholder="flat color, Magritte"
            />
          </div>
        </div>
      </section>

      {/* Style source — a universe / mood board as the art-direction base */}
      <StyleSourceSection chooseUniverse={chooseUniverse} lists={lists} production={visualPlanner ? form.production : null} styleSource={form.styleSource} sketchSet={!!form.sketchSet} tasteOn={tasteOn && !form.sketchSet} patchForm={patchForm} />


      {visualPlanner && <ProductionSubjects selected={selected} boards={lists.boards} production={form.production} video={form.targetAbility === 'video'}
        universeId={form.styleSource.universeId} patchForm={patchForm} />}
      {!form.sketchSet && <details open={form.brief.seedRefs.length > 0 || !visualPlanner} className="space-y-3">
        <summary className="cursor-pointer text-sm text-port-text-muted">Additional catalog inspiration</summary>
        <SeedEntriesField
          seedRefs={form.brief.seedRefs} universeId={form.styleSource.universeId}
          onChange={next => patchForm(['brief', 'seedRefs'], next)}
        />
      </details>}

      {/* Generation — fields adapt to the selected output type (#2769) */}
      {!form.sketchSet && <GenerationSection single={destinationFor(form.production.destination)?.single} openingFrame={visualPlanner && form.production.openingFrame} ability={form.targetAbility} generation={generation} limits={limits} warning={tasteOn ? null : music.warning} patchForm={patchForm} />}

      {form.targetAbility === 'music' && (
        <MusicTasteSection musicTaste={form.musicTaste} music={music} patchForm={patchForm} />
      )}

      {/* Render backend — which image/video backend actually renders (#3135) */}
      {!form.sketchSet && <RenderBackendSection fields={fields} form={form} models={models} patchForm={patchForm} />}

      {!form.sketchSet && writer}
      {!form.sketchSet && schedule}

      {/* Feedback conditioning */}
      <section className="space-y-2 border-t border-port-border pt-4">
        <h3 className="text-sm font-semibold text-port-text">Feedback conditioning</h3>
        <div className="flex items-center gap-3">
          <label className={`${labelCls} mb-0`} htmlFor="commission-feedback-window">Recent reactions to steer by</label>
          <input
            id="commission-feedback-window"
            type="number"
            min={0}
            max={50}
            className={`${inputCls} w-20`}
            value={form.feedbackWindow}
            onChange={(e) => patchForm(['feedbackWindow'], e.target.value)}
          />
        </div>
        <p className="text-xs text-port-text-muted">
          The last N ratings + notes are folded into the next run&apos;s brief. 0 disables conditioning.
        </p>
      </section>


      <div className="flex items-center gap-2 border-t border-port-border pt-4">
        <button
          onClick={save}
          disabled={saving || isTextOverLimit(form.brief.intent, COMMISSION_INTENT_MAX)}
          className="port-btn port-btn-primary"
        >
          {saving ? 'Saving…' : saveLabel}
        </button>
        {onCancel && (
          <button onClick={onCancel} className="text-port-text-muted hover:text-port-text px-4 py-2 text-sm">Cancel</button>
        )}
      </div>
    </div>
  );
}

// The catalog entries (characters, places, objects) each run builds from.
function SeedEntriesField({ seedRefs, universeId, onChange }) {
  const [picking, setPicking] = useState(false);
  // id → card, or null once the catalog answered without it (deleted). An absent id is not read yet.
  const [cards, setCards] = useState({});
  const [loadError, setLoadError] = useState(null);
  const unread = seedRefs.filter((id) => !Object.hasOwn(cards, id)).join(',');

  useEffect(() => {
    if (!unread || loadError) return undefined;
    let current = true;
    const ids = unread.split(',');
    getCatalogIngredientCards(ids, { silent: true })
      .then((rows) => {
        if (!current) return;
        const byId = new Map(rows.map((row) => [row.id, row]));
        setCards((prev) => ({ ...prev, ...Object.fromEntries(ids.map((id) => [id, byId.get(id) || null])) }));
      })
      .catch((error) => { if (current) setLoadError(error); });
    return () => { current = false; };
  }, [unread, loadError]);

  const room = Math.max(0, COMMISSION_SEED_REFS_USED - seedRefs.length);
  // A merged entry is stored under its old id but listed by the picker under its new one.
  const excludeIds = seedRefs.flatMap((id) => [id, cards[id]?.canonicalId].filter(Boolean));
  const add = (picked) => {
    setCards((prev) => ({ ...prev, ...Object.fromEntries(picked.map((entry) => [entry.id, entry])) }));
    onChange([...seedRefs, ...picked.map((entry) => entry.id)]);
  };

  return (
    <div role="group" aria-labelledby="commission-seeds-label" className="space-y-2">
      <span id="commission-seeds-label" className={`${labelCls} mb-0 block`}>Catalog entries (optional)</span>
      {seedRefs.length > 0 && (
        <ul className="flex flex-wrap gap-2">
          {seedRefs.map((id) => {
            const card = cards[id];
            const name = card ? card.name || '(untitled)' : card === null ? `Missing entry (${id})` : loadError ? id : 'Loading…';
            return (
              <li key={id} className={`flex max-w-full items-center gap-1 rounded border pl-2 text-sm ${card === null ? 'border-port-warning text-port-warning' : 'border-port-border text-port-text'}`}>
                <span className="min-w-0 truncate py-1">{name}</span>
                <button type="button" aria-label={`Remove ${name}`} onClick={() => onChange(seedRefs.filter((ref) => ref !== id))}
                  className="flex min-h-8 min-w-8 shrink-0 items-center justify-center text-port-text-muted hover:text-port-text pointer-coarse:min-h-11 pointer-coarse:min-w-11">
                  <X size={14} aria-hidden="true" />
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {loadError && <ListLoadError what="the catalog entries" error={loadError} onRetry={() => setLoadError(null)} />}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={room === 0} onClick={() => setPicking(true)}>
          <Plus size={14} aria-hidden="true" /> Add entries
        </button>
        <p className="text-xs text-port-text-muted">
          {room === 0
            ? `A run uses the first ${COMMISSION_SEED_REFS_USED} entries, so no more can be added.`
            : `Each run builds from these characters, places and objects, up to ${COMMISSION_SEED_REFS_USED}.`}
        </p>
      </div>
      <IngredientPicker
        open={picking}
        onClose={() => setPicking(false)}
        onSelect={add}
        multi
        maxSelected={room}
        excludeIds={excludeIds}
        preferUniverseId={universeId || null}
      />
    </div>
  );
}

// The universe and/or mood board a commission draws its look from — the same
// pickers Code Animation offers. Each run resolves them fresh on the server
// (services/creativeCommissions/styleSource.js): the universe's style tags,
// notes, and style images plus the board's through-line and pins become the
// art-direction base the Creative Director works from; the Style notes above
// refine it.
function StyleSourceSection({ chooseUniverse, lists, production, styleSource, sketchSet, tasteOn, patchForm }) {
  return (
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">{production ? 'Universe & mood board' : 'Style source'}</h3>
      <p className="text-xs text-port-text-muted">
        {sketchSet
          ? 'Pick a universe or mood board and every image and clip takes its palette, light and materials, not its subjects. One that starts from another board keeps that board’s look.'
          : 'A universe supplies the visual style. The mood board guides the subject’s look, lighting and feel.'}
      </p>
      <UniverseMoodBoardPicker
        lists={lists}
        idPrefix="commission"
        labelClass={labelCls}
        inputClass={inputCls}
        universeId={styleSource.universeId}
        moodBoardChoice={styleSource.moodBoardChoice}
        onUniverseChange={chooseUniverse}
        onBoardChoiceChange={(value) => patchForm(['styleSource', 'moodBoardChoice'], value)}
      />
      {production && boardIdFromChoice(styleSource.moodBoardChoice) && (
        <BoardSamples key={styleSource.moodBoardChoice} id={styleSource.moodBoardChoice} />
      )}
      {production && styleSource.universeId && (
        <label htmlFor="commission-file-universe" className="flex items-start gap-2 text-sm text-port-text">
          <input id="commission-file-universe" type="checkbox" checked={production.fileInUniverse} className="mt-1"
            onChange={e => patchForm(['production', 'fileInUniverse'], e.target.checked)} />
          Follow this universe’s canon and file new catalog entries and renders here
        </label>
      )}
      {tasteOn && <MusicMoodNote universeId={styleSource.universeId} moodBoardId={boardIdFromChoice(styleSource.moodBoardChoice)} />}
    </section>
  );
}

// A taste run's music engine reads only the look's mood words, so say which they are.
function MusicMoodNote({ universeId, moodBoardId }) {
  const picked = !!(universeId || moodBoardId);
  const fetchMood = useCallback(
    () => getCommissionMusicMood({ universeId, moodBoardId }, { silent: true }).then(({ mood }) => [mood]),
    [universeId, moodBoardId],
  );
  const { items: [mood], state, error, retry } = useListResource(fetchMood, { enabled: picked });
  if (!picked) return null;
  if (state === 'error') return <ListLoadError what="the mood words" error={error} onRetry={retry} />;
  if (state !== 'ready') return null;
  return mood
    ? <p className="text-xs text-port-text-muted break-words">The music prompt adds: “Mood: {mood}.”</p>
    : <p className="text-xs text-port-warning">This look has no text, so it has no effect on the music.</p>;
}

// Generation params for the selected output type (#2769). Renders the ability's
// field descriptors (GENERATION_FIELDS_BY_ABILITY) generically so all five types
// share one layout — a select for enum fields, a bounded number input otherwise.
// The label names the type so it's clear which output these knobs drive.
function GenerationSection({ single, openingFrame, ability, generation, limits, warning, patchForm }) {
  // Backend pins (#3135) are rendered by RenderBackendSection — they need a
  // conditional model picker and live availability data the generic grid has no
  // room for, so they're excluded here rather than squeezed into a bare select.
  const quality = qualityReach(ability, generation);
  const fields = (GENERATION_FIELDS_BY_ABILITY[ability] || GENERATION_FIELDS_BY_ABILITY.video)
    .filter((f) => f.type !== 'backend' && (!single || f.key !== 'imageCount') && (f.key !== 'quality' || quality.shown));
  // Auto says nothing here: its backend is resolved at each run, which checks the shape itself.
  const formatIssue = videoFormatIssue(generation.videoMode, generation.aspectRatio, { textOnly: !openingFrame, modelId: generation.videoModelId });
  const abilityLabel = (ABILITY_OPTIONS.find((o) => o.id === ability) || ABILITY_OPTIONS[0]).label;
  return (
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Generation ({abilityLabel})</h3>
      <div className={`grid grid-cols-1 gap-3 ${fields.length > 1 ? '@lg:grid-cols-3' : ''}`}>
        {fields.map((field) => {
          if (field.key === 'targetDurationSeconds' && generation?.durationMode === 'auto') return null;
          const id = `commission-gen-${field.key}`;
          const value = generation?.[field.key] ?? '';
          const limit = limits[field.key];
          const tooLong = isOverLimit(value, limit);
          return (
            <div key={field.key}>
              <label className={labelCls} htmlFor={id}>{field.label}</label>
              {field.type === 'select' ? (
                <select
                  id={id}
                  className={inputCls}
                  value={value}
                  onChange={(e) => patchForm(['generation', field.key], e.target.value)}
                >
                  {field.options.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
                </select>
              ) : (
                <input
                  id={id}
                  type="number"
                  min={field.min}
                  max={limit?.seconds ?? field.max}
                  aria-invalid={tooLong || undefined}
                  aria-describedby={limit ? `${id}-limit` : undefined}
                  className={inputCls}
                  value={value}
                  onChange={(e) => patchForm(['generation', field.key], e.target.value)}
                />
              )}
              {limit && <p id={`${id}-limit`} role="status" className={`mt-1 text-xs ${tooLong ? 'text-port-error' : 'text-port-text-muted'}`}>{limit.text}</p>}
              {field.key === 'quality' && quality.partly && <p className="mt-1 text-xs text-port-text-muted">Cloud backends ignore Quality.</p>}
              {field.key === 'aspectRatio' && formatIssue && <p role="status" className="mt-1 text-xs text-port-warning">{formatIssue}</p>}
              {field.key === 'durationMode' && value === 'auto' && (
                <p className="text-xs text-port-text-muted mt-1">The length fits the brief, at most {HOSTED_CHOSEN_SECONDS_MAX} seconds on a cloud backend.</p>
              )}
            </div>
          );
        })}
      </div>
      {warning && <p className="text-xs text-port-warning">{warning}</p>}
    </section>
  );
}

// A stored choice that is not in the list, so the select never shows the default in its place.
function MissingOption({ id, list = [] }) {
  if (!id || list.some((entry) => entry.id === id)) return null;
  return <option value={id}>{id}{list.length > 0 && ' (not on this machine)'}</option>;
}

function MusicTasteSection({ musicTaste, music, patchForm }) {
  const { catalog, engine: selectedEngine, warning } = music;
  // A model saved without its engine is one of the default engine's.
  const pickedEngineId = musicTaste.musicEngineId || (musicTaste.musicModelId && catalog?.defaultEngine) || '';

  return (
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Digital Twin taste exploration</h3>
      <label className="flex items-center gap-2 text-sm text-port-text" htmlFor="commission-music-taste-enabled">
        <input
          id="commission-music-taste-enabled"
          type="checkbox"
          checked={musicTaste.enabled}
          onChange={(e) => patchForm(['musicTaste', 'enabled'], e.target.checked)}
        />
        Use my Digital Twin music taste for each scheduled original track
      </label>
      <p className="text-xs text-port-text-muted">
        Each run combines bounded listening anchors with a controlled amount of exploration. Raw listening history stays on this machine.
      </p>
      {musicTaste.enabled && (
        <div className="grid grid-cols-1 @lg:grid-cols-2 gap-3">
          <div>
            <span className={labelCls}>Taste source</span>
            <p className="text-sm text-port-text">Taste source: Digital Twin profile</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-music-taste-window">Listening window</label>
            <select
              id="commission-music-taste-window"
              className={inputCls}
              value={musicTaste.window}
              onChange={(e) => patchForm(['musicTaste', 'window'], e.target.value)}
            >
              <option value="week">Past week</option>
              <option value="month">Past month</option>
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-music-taste-anchors">Anchors per run</label>
            <input
              id="commission-music-taste-anchors"
              type="number"
              min={1}
              max={5}
              className={inputCls}
              value={musicTaste.anchorCount}
              onChange={(e) => patchForm(['musicTaste', 'anchorCount'], e.target.value)}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-music-taste-exploration">Exploration (%)</label>
            <input
              id="commission-music-taste-exploration"
              type="number"
              min={0}
              max={100}
              className={inputCls}
              value={musicTaste.explorationPercent}
              onChange={(e) => patchForm(['musicTaste', 'explorationPercent'], e.target.value)}
            />
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-music-taste-engine">Music engine</label>
            <select
              id="commission-music-taste-engine"
              className={inputCls}
              value={pickedEngineId}
              onChange={(e) => {
                patchForm(['musicTaste', 'musicEngineId'], e.target.value);
                patchForm(['musicTaste', 'musicModelId'], '');
              }}
            >
              <option value="">Automatic</option>
              <MissingOption id={pickedEngineId} list={catalog?.engines} />
              {(catalog?.engines || []).map((engine) => <option key={engine.id} value={engine.id}>{engine.name}</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="commission-music-taste-model">Music model</label>
            <select
              id="commission-music-taste-model"
              className={inputCls}
              value={musicTaste.musicModelId}
              onChange={(e) => {
                // A model belongs to one engine, so picking it picks that engine too.
                if (e.target.value && selectedEngine) patchForm(['musicTaste', 'musicEngineId'], selectedEngine.id);
                patchForm(['musicTaste', 'musicModelId'], e.target.value);
              }}
            >
              <option value="">{pickedEngineId ? `Default model${selectedEngine ? ` (${selectedEngine.defaultModelId})` : ''}` : 'Automatic'}</option>
              <MissingOption id={musicTaste.musicModelId} list={selectedEngine?.models} />
              {(selectedEngine?.models || []).map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}
            </select>
          </div>
        </div>
      )}
      {musicTaste.enabled && warning && <p className="text-xs text-port-warning">{warning}</p>}
    </section>
  );
}

const hostedImageModels = {
  fal: FAL_IMAGE_FAMILIES.map(family => ({ id: family.textEndpoint, label: family.label })),
  google: GOOGLE_IMAGE_MODEL_OPTIONS,
  higgsfield: HIGGSFIELD_IMAGE_MODEL_OPTIONS,
  runway: RUNWAY_IMAGE_MODELS,
};

function hostedModels(kind, mode, openingFrame) {
  if (kind === 'image') return hostedImageModels[mode];
  if (!openingFrame) {
    if (mode === 'fal') return FAL_VIDEO_MODELS.filter(model => model.kind === 't2v');
    if (mode === 'runway') return RUNWAY_VIDEO_MODELS.filter(runwayModelTakesText);
    if (mode === 'higgsfield') return HIGGSFIELD_VIDEO_MODELS.filter(model => model.endpoints.text);
  }
  return filmClipModelOptions(mode);
}

const loadImageModels = () => listImageModels({ silent: true });
const loadVideoModels = () => listVideoModels({ silent: true });
const loadProviders = async () => (await getProviders({ silent: true })).providers;

function useBackendModels(fields) {
  const image = useListResource(loadImageModels, { enabled: fields.some(f => f.modelKind === 'image') });
  const video = useListResource(loadVideoModels, { enabled: fields.some(f => f.modelKind === 'video') });
  return { image: image.items, video: video.items, resources: { image, video } };
}

/**
 * Render-backend pin for the selected output type (#3135) — a mode selector plus
 * a conditional model picker, mirroring the UX already shipped for pipeline
 * visual stages (VisualGenSettings.jsx). Rendered only for abilities that
 * actually enqueue that kind of render (image / video / music-video); `music` and
 * `series` declare no backend fields, so the whole section disappears.
 *
 * 'Auto' is the default and a true no-op: the scheduled fire resolves the
 * install-wide default exactly as it did before pins existed.
 */
function RenderBackendSection({ fields, form, models, patchForm }) {
  const { generation, production } = form;
  const pins = (kind) => fields.some(({ modelKind }) => modelKind === kind);
  const { missingBackend } = useRenderBackends({ image: pins('image'), video: pins('video') });

  if (fields.length === 0) return null;

  return (
    <section className="space-y-3 border-t border-port-border pt-4">
      <h3 className="text-sm font-semibold text-port-text">Render backend</h3>
      {Object.entries(models.resources).map(([kind, { error, retry }]) => error && (
        <ListLoadError key={kind} what={`local ${kind} models`} error={error} onRetry={retry} />
      ))}
      <p className="text-xs text-port-text-muted">
        Auto follows Media Gen Settings. Choose a backend to see its models. Hosted renders can incur charges
        and receive the prompts and reference images for that step.
      </p>
      <div className="grid grid-cols-1 @lg:grid-cols-2 gap-3">
        {fields.map((field) => {
          const { stage } = field;
          const modeId = `commission-gen-${stage || field.key}`;
          const modelId = `commission-gen-${stage ? `${stage}-model` : field.modelKey}`;
          const mode = (stage ? production[stage].mode : generation?.[field.key]) || RENDER_BACKEND_AUTO;
          const model = stage ? production[stage].modelId : generation?.[field.modelKey];
          const showModel = field.modelModes.includes(mode);
          const local = mode === 'local';
          const list = local ? models[field.modelKind] : (showModel ? hostedModels(field.modelKind, mode, production.openingFrame)
            .filter(m => m.id.length <= COMMISSION_RENDER_MODEL_MAX) : []);
          const modelLabel = local || stage ? field.modelLabel : field.modelKind === 'image' ? 'Image model' : 'Video model';
          const configured = usesProduction(form) && (production.destination || production.fileInUniverse || production.subjects.length || production.openingFrame);
          // Warn, never hide: a pin that stopped applying must stay visible and editable. `local` counts as
          // missing only without a pythonPath, which the local-model picker below already makes obvious.
          const unavailable = ![RENDER_BACKEND_AUTO, 'local', 'inherit'].includes(mode) && missingBackend(field.modelKind, mode);
          return (
            <div key={modeId} className="min-w-0 space-y-2">
              <div>
                <label className={labelCls} htmlFor={modeId}>{field.label}</label>
                <select
                  id={modeId}
                  className={inputCls}
                  value={mode}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (stage) {
                      patchForm(['production', stage], { mode: next, modelId: null });
                      return;
                    }
                    patchForm(['generation', field.key], next);
                    // Model ids belong to one backend, even if both backends have catalogs.
                    patchForm(['generation', field.modelKey], null);
                  }}
                >
                  {field.options.map(([val, lbl]) => <option key={val} value={val}>{lbl}</option>)}
                </select>
                {unavailable && (
                  <p className="text-xs text-port-warning mt-1">
                    This backend is not set up. {configured ? 'Production needs this backend. Enable it in ' : 'Runs use the default until you set it up in '}<Link to={MEDIA_SETTINGS_PATH} className="underline">Media Gen Settings</Link>.
                  </p>
                )}
              </div>
              {showModel && (
                <div>
                  <label className={labelCls} htmlFor={modelId}>{modelLabel}</label>
                  <select
                    id={modelId}
                    className={inputCls}
                    value={model || ''}
                    onChange={e => stage
                      ? patchForm(['production', stage], { mode, modelId: e.target.value || null })
                      : patchForm(['generation', field.modelKey], e.target.value || null)}
                  >
                    <option value="">Default ({local ? list.find((m) => m.default)?.name || list[0]?.name || 'install default' : 'backend default'})</option>
                    <MissingOption id={model} list={list} />
                    {list.map((m) => <option key={m.id} value={m.id}>{m.name || m.label || m.id}</option>)}
                  </select>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

// Which local model the default comes to on this install, or why there is none.
function LocalWriterNote() {
  const [writer, setWriter] = useState(null);
  useEffect(() => {
    let cancelled = false;
    getSketchWriter({ silent: true })
      .then((value) => { if (!cancelled) setWriter(value); })
      .catch(() => { /* the default option still says it is a local model */ });
    return () => { cancelled = true; };
  }, []);
  if (!writer) return null;
  return writer.reason
    ? <p className="text-xs text-port-warning">{writer.reason}</p>
    : <p className="text-xs text-port-text-muted">The default is now {writer.provider} with {writer.model}.</p>;
}

// AI provider/model picker for the commission's CD cognitive stages (treatment +
// plan). Mirrors SeriesLlmPicker: fetches the provider list, drives the shared
// ProviderModelSelector, and reports changes up to form state via `onChange`.
// Only agent-harness (CLI/TUI) providers are offered — an API-type provider
// injected into a CoS agent task trips the server's harness-boundary guard. A
// sketch set is the opposite (`toolFree`): one text call that must not need tools.
//
// The empty option deliberately does NOT name a specific provider: an unset pin
// resolves at fire time to `settings.creativeDirector.{treatment,plan}` (falling
// back to the active provider only when those stages are themselves unassigned),
// so naming the registry's active provider here would misreport the processor on
// installs that assign the CD stages separately. Label it neutrally; the section
// helper text points the user at their Creative Director assignment.
function AssignmentPicker({ allProviders, design, assignment, onChange, onEffortChange, toolFree = false, strictToolFree = false }) {
  const providers = useMemo(() => allProviders.filter(strictToolFree ? supportsStrictToolFreeOneShot : toolFree ? supportsToolFreeOneShot : isProcessProvider), [allProviders, toolFree, strictToolFree]);

  const availableModels = useMemo(() => {
    const p = providers.find((x) => x.id === assignment.providerId);
    return p?.models || [];
  }, [providers, assignment.providerId]);

  // A combination is judged by its own method: the server accepts an API one, refuses a TUI one,
  // and checks a CLI one by name when the commission runs. Only a saved provider is looked up in the list.
  const ref = parseProviderRef(assignment.providerId);
  const cannotRunWithoutTools = strictToolFree && !!assignment.providerId && (ref?.kind === 'composite'
    ? ref.method === 'tui'
    : allProviders.length > 0 && !providers.some(provider => provider.id === assignment.providerId));

  return (<>
    {cannotRunWithoutTools && (
      <p className="text-xs text-port-warning">The saved provider cannot run this commission without tools. Choose a compatible provider or the local default.</p>
    )}
    <ProviderModelSelector
      providers={providers}
      composeMethods={toolFree ? ['api'] : ['cli', 'tui']}
      selectedProviderId={assignment.providerId || ''}
      selectedModel={assignment.model || ''}
      effort={assignment.effort || ''}
      onEffortChange={onEffortChange}
      availableModels={availableModels}
      onProviderChange={(id) => onChange({ providerId: id || '', model: '', effort: '' })}
      onModelChange={(model) => onChange({ ...assignment, model: model || '' })}
      label={design ? 'Design provider' : 'Provider'}
      modelLabel={design ? 'Design model' : 'Model'}
      modelDisabled={availableModels.length === 0 && !isCompositeProviderId(assignment.providerId)}
      alwaysShowModel
      highlightToolUse={!toolFree}
      emptyProviderOption={design ? 'Same as render prompt writer' : toolFree ? 'Default (a local model)' : 'Install default (Creative Director assignment)'}
      emptyModelOption="Default model"
    />
  </>);
}

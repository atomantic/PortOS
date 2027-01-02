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
import { BookOpen, CalendarClock, ChevronDown, Image, Images, PenLine, Pencil, Plus, ScanFace, SlidersHorizontal, Video, WandSparkles, X } from '../icons';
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
import { COMMISSION_RENDER_MODEL_MAX } from '../../../../server/lib/creative/creativeCommissionSpec.js';
import UniverseMoodBoardPicker, { useStyleSourceLists } from '../media/UniverseMoodBoardPicker';
import CronSchedulePicker from '../CronSchedulePicker';
import useListResource from '../../hooks/useListResource.js';
import { boardIdFromChoice } from '../../lib/styleSourceChoice.js';
import useUserTimezone from '../../hooks/useUserTimezone.js';
import {
  inputCls, labelCls,
  describeSchedule,
  renderFields, usesProduction, clipLengthLimit, MEDIA_SETTINGS_PATH, RENDER_BACKEND_AUTO,
  COMMISSION_NAME_MAX, COMMISSION_INTENT_MAX, COMMISSION_SEED_REFS_USED, COMMISSION_STYLE_SPEC_MAX, COMMISSION_BRIEF_TAG_MAX,
} from './commissionForm.js';
import CommissionBuilder, { CommissionBrief } from './CommissionBuilder.jsx';
import ProductionSubjects, { BoardSamples, useProductionCards } from './ProductionSubjects.jsx';
import SketchSetSection from './SketchSetSection.jsx';
import useRenderBackends from './useRenderBackends.js';
import useCommissionMusicEngine from './useCommissionMusicEngine.js';

// A limit without `seconds` only says something about the length.
const isOverLimit = (value, limit) => !!limit?.seconds && Number(value) > limit.seconds;

function isFeedbackWindowInvalid(value) {
  if (value === '' || value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return true;
  const n = Number(value);
  return !Number.isInteger(n) || n < 0 || n > 50;
}

export default function CommissionConfigForm({ form, patchForm, saving, onSave, onCancel, saveLabel = 'Save', showEnabled = false, saveRef, onValidationError }) {
  const userTimezone = useUserTimezone();
  const [review, setReview] = useState(false);
  const feedbackWindowInvalid = isFeedbackWindowInvalid(form.feedbackWindow);
  const [moreOptionsOpen, setMoreOptionsOpen] = useState(feedbackWindowInvalid);
  useEffect(() => {
    if (feedbackWindowInvalid) setMoreOptionsOpen(true);
  }, [feedbackWindowInvalid]);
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
  const visualPlanner = usesProduction(form);
  const choices = useStageChoices(fields, form, visualPlanner, providers, models);
  return (
    <div className="@container min-w-0 space-y-2.5 [&_input]:scroll-mb-20 [&_select]:scroll-mb-20 [&_textarea]:scroll-mb-20">
      <div className="flex items-center gap-2">
        <label className="flex min-w-0 flex-1 items-center gap-2 text-port-text" htmlFor="commission-name">
          <Pencil size={15} className="shrink-0 text-port-text-muted" aria-hidden="true" />
          <span className="sr-only">Name</span>
          <input id="commission-name" className="min-h-8 min-w-0 flex-1 rounded bg-transparent px-1 font-semibold hover:bg-port-bg focus:bg-port-bg pointer-coarse:min-h-11"
            value={form.name} maxLength={COMMISSION_NAME_MAX} onChange={e => patchForm(['name'], e.target.value)} placeholder="Commission name" />
        </label>
        {!form.sketchSet && <button type="button" aria-expanded={review} onClick={() => setReview(!review)}
          className="inline-flex min-h-8 shrink-0 items-center gap-1 text-xs font-medium text-port-accent-text hover:underline pointer-coarse:min-h-11">
          <BookOpen size={15} aria-hidden="true" /> {review ? 'Hide brief' : 'Read brief'}
        </button>}
      </div>
      {review && !form.sketchSet && <CommissionBrief form={form} lists={lists} cards={selected.cards} choices={choices} />}
      {form.sketchSet
        ? <SketchSetSection sketchSet={form.sketchSet} aspectRatio={generation.aspectRatio} patchForm={patchForm} />
        : <CommissionBuilder form={form} patchForm={patchForm} limits={limits} warning={tasteOn ? null : music.warning} />}
      <div>
        <label className="sr-only" htmlFor="commission-intent">{form.sketchSet ? 'Direction (optional)' : 'Intent'}</label>
        <LimitedTextarea id="commission-intent" rows={2} className={`${inputCls} block resize-y`}
          value={form.brief.intent} limit={COMMISSION_INTENT_MAX}
          onChange={e => patchForm(['brief', 'intent'], e.target.value)}
          placeholder={form.sketchSet ? 'Direction for every sketch (optional)' : 'Describe the idea, action or feeling…'} />
      </div>
      <StyleSourceSection chooseUniverse={chooseUniverse} lists={lists} production={visualPlanner ? form.production : null}
        styleSource={form.styleSource} tasteOn={tasteOn && !form.sketchSet} patchForm={patchForm} />
      {visualPlanner && <ProductionSubjects selected={selected} boards={lists.boards} production={form.production} video={form.targetAbility === 'video'}
        universeId={form.styleSource.universeId} patchForm={patchForm} />}
      {form.targetAbility === 'music' && <MusicTasteSection musicTaste={form.musicTaste} music={music} patchForm={patchForm} />}
      <ModelStages choices={choices} form={form} visualPlanner={visualPlanner} providers={providers} models={models} patchForm={patchForm} />
      <div className="divide-y divide-port-border border-t border-port-border">
        <details onToggle={revealDetails} className="scroll-mb-20">
          <summary className={summaryCls}>
            <CalendarClock size={15} aria-hidden="true" /> Schedule
            <span className="ml-auto truncate text-port-text-muted">{describeSchedule(form.schedule)}</span>
            <ChevronDown className={arrowCls} size={14} aria-hidden="true" />
          </summary>
          <div className="pb-3">
            <CronSchedulePicker value={form.schedule} valueShape="commission" timezone={form.schedule.timezone || userTimezone}
              onChange={next => patchForm(['schedule'], next)} />
          </div>
        </details>
        <details
          open={moreOptionsOpen}
          onToggle={(e) => {
            setMoreOptionsOpen(e.currentTarget.open);
            revealDetails(e);
          }}
          className="scroll-mb-20"
        >
          <summary className={summaryCls}>
            <SlidersHorizontal size={15} aria-hidden="true" /> More options
            <span className="ml-auto truncate text-port-text-muted">
              {form.brief.seedRefs.length > 0 && !form.sketchSet
                ? `${form.brief.seedRefs.length} catalog ${form.brief.seedRefs.length === 1 ? 'entry' : 'entries'}`
                : form.brief.genre || 'Style, inspiration & feedback'}
            </span>
            <ChevronDown className={arrowCls} size={14} aria-hidden="true" />
          </summary>
          <div className="space-y-3 pb-2">
            <div className="grid grid-cols-1 @min-[20rem]:grid-cols-2 gap-2">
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
            {/* A sketch set reads no entries, but ones it still keeps block their delete, so they stay removable. */}
            {(!form.sketchSet || form.brief.seedRefs.length > 0) && <SeedEntriesField seedRefs={form.brief.seedRefs} universeId={form.styleSource.universeId}
              unused={Boolean(form.sketchSet)} onChange={next => patchForm(['brief', 'seedRefs'], next)} />}
            <label className="flex items-center gap-2 text-xs text-port-text" htmlFor="commission-feedback-window">
              Recent reactions to steer by
              <input id="commission-feedback-window" type="number" min={0} max={50} className={`${inputCls} max-w-18`}
                value={form.feedbackWindow} onChange={e => patchForm(['feedbackWindow'], e.target.value)} />
              <span className="text-port-text-muted">0 for none</span>
            </label>
          </div>
        </details>
      </div>
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-end gap-2 border-t border-port-border bg-port-card py-2 after:absolute after:inset-x-0 after:top-full after:h-4 after:bg-port-card">
        {showEnabled && <label className="mr-auto flex min-h-8 items-center gap-2 text-xs text-port-text pointer-coarse:min-h-11">
          <input type="checkbox" checked={form.enabled} onChange={e => patchForm(['enabled'], e.target.checked)} />
          Run on schedule
        </label>}
        {onCancel && <button type="button" onClick={onCancel} className="port-btn port-btn-secondary">Cancel</button>}
        <button type="button" onClick={save} disabled={saving || isTextOverLimit(form.brief.intent, COMMISSION_INTENT_MAX)}
          className="port-btn port-btn-primary">
          {saving ? 'Saving…' : saveLabel}
        </button>
      </div>
    </div>
  );
}

// Leave room for the pinned action bar when opening an editor near the bottom of the drawer.
function reveal(el) {
  el?.scrollIntoView?.({ block: 'nearest' });
}

function revealDetails({ currentTarget }) {
  if (currentTarget.open) reveal(currentTarget);
}

const summaryCls = 'flex min-h-9 cursor-pointer list-none items-center gap-2 text-xs font-medium text-port-text pointer-coarse:min-h-11';
const arrowCls = 'shrink-0 text-port-text-muted in-open:rotate-180';

function SeedEntriesField({ seedRefs, universeId, unused, onChange }) {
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
        {!unused && <button type="button" className="port-btn port-btn-secondary" disabled={room === 0} onClick={() => setPicking(true)}>
          <Plus size={14} aria-hidden="true" /> Add entries
        </button>}
        <p className="text-xs text-port-text-muted">
          {unused ? 'Sketch sets do not use these entries.' : room === 0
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
        types={['character', 'place', 'object']}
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
// art-direction base for each run.
function StyleSourceSection({ chooseUniverse, lists, production, styleSource, tasteOn, patchForm }) {
  return (
    <section className="space-y-1.5" aria-label="Style source">
      <UniverseMoodBoardPicker
        compact
        lists={lists}
        idPrefix="commission"
        labelClass={labelCls}
        inputClass={inputCls}
        universeId={styleSource.universeId}
        moodBoardChoice={styleSource.moodBoardChoice}
        onUniverseChange={chooseUniverse}
        onBoardChoiceChange={(value) => patchForm(['styleSource', 'moodBoardChoice'], value)}
      />
      {production && (styleSource.universeId || boardIdFromChoice(styleSource.moodBoardChoice)) && (
        <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs">
          {styleSource.universeId && <label htmlFor="commission-file-universe" className="flex min-h-7 items-center gap-2 text-port-text pointer-coarse:min-h-11">
            <input id="commission-file-universe" type="checkbox" checked={production.fileInUniverse}
              onChange={e => patchForm(['production', 'fileInUniverse'], e.target.checked)} />
            Follow canon and save here
          </label>}
          {boardIdFromChoice(styleSource.moodBoardChoice) && <BoardSamples key={styleSource.moodBoardChoice} id={styleSource.moodBoardChoice} />}
        </div>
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

const renderStages = {
  references: ['References', Images], castSheets: ['Cast sheets', ScanFace],
  videoMode: ['Video', Video], imageMode: ['Image', Image],
};

function useStageChoices(fields, form, visualPlanner, providers, models) {
  const { generation, production, assignment, design } = form;
  const toolFree = !!form.sketchSet || visualPlanner;
  const designs = visualPlanner && production.subjects.some(s => s.source !== 'existing');
  const pins = kind => fields.some(field => field.modelKind === kind);
  const { missingBackend } = useRenderBackends({ image: pins('image'), video: pins('video') });
  const writerName = (choice, fallback) => choice.model || providers.items.find(p => p.id === choice.providerId)?.name || choice.providerId || fallback;
  const stages = fields.map(field => {
    const { stage, modelKind } = field;
    const id = stage || field.key;
    const mode = (stage ? production[stage].mode : generation[field.key]) || RENDER_BACKEND_AUTO;
    const model = stage ? production[stage].modelId : generation[field.modelKey];
    const local = mode === 'local';
    const showModel = field.modelModes.includes(mode);
    const list = local ? models[modelKind] : showModel
      ? hostedModels(modelKind, mode, production.openingFrame).filter(m => m.id.length <= COMMISSION_RENDER_MODEL_MAX) : [];
    const match = list.find(m => m.id === model);
    const backend = mode === 'inherit' ? 'As references' : mode === RENDER_BACKEND_AUTO ? 'Auto' : field.options.find(([v]) => v === mode)?.[1] || mode;
    const value = match?.name || match?.label || model || backend;
    const unavailable = ![RENDER_BACKEND_AUTO, 'local', 'inherit'].includes(mode) && missingBackend(modelKind, mode);
    const [label, icon] = renderStages[id];
    return { field, id, mode, model, local, showModel, list, value, unavailable, label, icon };
  });
  return {
    stages, toolFree,
    writer: writerName(assignment, toolFree ? 'Local default' : 'Default'),
    designer: designs ? writerName(design, 'As writer') : null,
  };
}

function ModelStages({ choices, form, visualPlanner, providers, models, patchForm }) {
  const [active, setActive] = useState(null);
  const { assignment, design, production } = form;
  const { writer, designer, stages, toolFree } = choices;
  const configured = visualPlanner && (production.destination || production.fileInUniverse || production.subjects.length || production.openingFrame);
  const button = (id, label, Icon, value) => (
    <button type="button" key={id} aria-expanded={active === id} title={`${label} · ${value}`}
      className={`min-w-0 flex-[1_0_6.5rem] space-y-1 rounded-lg border px-2 py-1.5 text-left text-xs hover:border-port-accent/60 ${active === id ? 'border-port-accent bg-port-accent/10' : 'border-port-border bg-port-bg/50'}`}
      onClick={() => setActive(active === id ? null : id)}>
      <span className="flex items-center gap-1 font-medium text-port-text"><Icon size={14} aria-hidden="true" className="shrink-0 text-port-accent-text" /> {label}</span>
      <span className="block truncate text-port-text-muted">{value}</span>
    </button>
  );
  return (
    <section className="min-w-0 space-y-2 border-t border-port-border pt-2">
      <h3 className="text-sm font-semibold text-port-text">Models</h3>
      <div className="flex flex-wrap gap-1.5">
        {button('writer', 'Writer', PenLine, writer)}
        {designer && button('design', 'Design', WandSparkles, designer)}
        {stages.map(({ id, label, icon, value }) => button(id, label, icon, value))}
      </div>
      {providers.error && <ListLoadError what="AI providers" error={providers.error} onRetry={providers.retry} />}
      {Object.entries(models.resources).map(([kind, { error, retry }]) => error && (
        <ListLoadError key={kind} what={`local ${kind} models`} error={error} onRetry={retry} />
      ))}
      <AssignmentPicker allProviders={providers.items} toolFree={toolFree} strictToolFree={visualPlanner} panel={active === 'writer' ? reveal : null}
        assignment={assignment} onChange={next => patchForm(['assignment'], next)} onEffortChange={effort => patchForm(['assignment', 'effort'], effort)} />
      {toolFree && !assignment.providerId && <LocalWriterNote expanded={active === 'writer'} />}
      {designer && <AssignmentPicker allProviders={providers.items} toolFree strictToolFree design panel={active === 'design' ? reveal : null}
        assignment={design} onChange={next => patchForm(['design'], next)} onEffortChange={effort => patchForm(['design', 'effort'], effort)} />}
      {stages.map(({ field, id, mode, model, local, showModel, list, unavailable }) => {
        const { stage } = field;
        const modeId = `commission-gen-${id}`;
        const modelId = `commission-gen-${stage ? `${stage}-model` : field.modelKey}`;
        const modelLabel = local || stage ? field.modelLabel : field.modelKind === 'image' ? 'Image model' : 'Video model';
        return (
          <div key={id} hidden={active !== id && !unavailable}>
            <div ref={active === id ? reveal : null} hidden={active !== id} className="grid scroll-mb-20 gap-2 @min-[22rem]:grid-cols-2">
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
              <p className="col-span-full text-xs text-port-text-muted">{local ? 'Uses a model on this machine.' : mode === 'inherit' ? 'Uses the reference image backend and model.' : 'Auto follows Media Gen Settings. Hosted renders send prompts and references to the provider and may incur charges.'}</p>
            </div>
            {unavailable && (
              <p className="text-xs text-port-warning mt-1">
                {field.label} · This backend is not set up. {configured ? 'Production needs this backend. Enable it in ' : 'Runs use the default until you set it up in '}<Link to={MEDIA_SETTINGS_PATH} className="underline">Media Gen Settings</Link>.
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}

// Which local model the default comes to on this install, or why there is none.
function LocalWriterNote({ expanded }) {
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
    : <p hidden={!expanded} className="text-xs text-port-text-muted">The default is now {writer.provider} with {writer.model}.</p>;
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
function AssignmentPicker({ panel, allProviders, design, assignment, onChange, onEffortChange, toolFree = false, strictToolFree = false }) {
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
    <div ref={panel} hidden={!panel} className="scroll-mb-20 space-y-1">
      <p className="text-xs text-port-text-muted">
        {design ? 'One extra call designs all new subjects.' : toolFree ? 'Writes prompts without tools. The default stays on this machine.' : 'Writes the treatment and production plan.'}
      </p>
      <ProviderModelSelector
        dense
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
    </div>
  </>);
}

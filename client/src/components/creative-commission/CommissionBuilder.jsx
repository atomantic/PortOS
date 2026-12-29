/** Editable sentence projected directly from the commission form's saved choices. */
import { useCallback } from 'react';
import CodeSongLibrary from '../music/studio/CodeSongLibrary.jsx';
import { getTrack, searchTrackSummaries } from '../../services/apiTracks.js';
import useListResource from '../../hooks/useListResource.js';
import { COMMISSION_DESTINATIONS, destinationFor } from '../../../../server/lib/creative/commissionProduction.js';
import { libraryForType } from '../../lib/creativeLibraries.js';
import useImageTo3dTargets from '../../hooks/useImageTo3dTargets.js';
import ListLoadError from '../ui/ListLoadError';
import { ABILITY_OPTIONS, BOARD_FOLLOW_UNIVERSE, BOARD_NONE, GENERATION_FIELDS_BY_ABILITY, qualityReach, inputCls, labelCls, mergeGenerationForAbility, productionCounts, usesProduction } from './commissionForm.js';
import { ChevronDown } from '../icons';

const token = 'inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border border-port-accent/30 bg-port-accent/10 px-2 py-1 align-middle text-sm font-medium leading-5 text-port-accent hover:bg-port-accent/20 focus-within:ring-2 focus-within:ring-port-accent pointer-coarse:min-h-11';

function Choice({ label, value, display, onChange, children }) {
  return (
    <span className={`${token} relative`}>
      <span aria-hidden="true" className="truncate">{display}</span>
      <ChevronDown size={14} aria-hidden="true" className="shrink-0" />
      <select className="absolute inset-0 h-full w-full cursor-pointer opacity-0" aria-label={label} value={value} onChange={e => onChange(e.target.value)}>
        {children}
      </select>
    </span>
  );
}

function Edit({ field, children }) {
  return (
    <button type="button" className={token} onClick={() => {
      const target = document.getElementById(field);
      target?.scrollIntoView?.({ block: 'center' });
      target?.focus({ preventScroll: true });
    }}>
      <span className="truncate">{children}</span>
    </button>
  );
}

const searchSaved = async (params, options) => {
  const result = await searchTrackSummaries(params, options);
  return { ...result, items: result.items.map(row => ({ ...row, trackId: row.id })) };
};

function SongPicker({ trackId, patchForm }) {
  const load = useCallback(async () => [await getTrack(trackId, { silent: true })], [trackId]);
  const { items: [track], error, retry } = useListResource(load, { enabled: !!trackId });
  const select = id => patchForm(['production', 'trackId'], id);
  return (
    <div className="space-y-1 text-xs text-port-text-muted">
      <div className="flex items-center justify-between gap-2">
        <span>Song{trackId && ` · ${track?.title || trackId}`}</span>
        {trackId && <button type="button" className="text-port-accent hover:underline" onClick={() => select(null)}>Clear song</button>}
      </div>
      {error && <ListLoadError what="the selected song" error={error} onRetry={retry} />}
      {track && !track.audioFilename && <p className="text-port-warning">Choose a song with audio before running.</p>}
      <CodeSongLibrary searchSaved={searchSaved} current={track?.title} onSavedPick={row => select(row.trackId)} />
    </div>
  );
}

const readyTarget = t => t.available && t.installed;

function Model3dPicker({ production, patchForm }) {
  const { targets, error, reload, loading } = useImageTo3dTargets();
  const selected = production.model3dTarget || '';
  return (
    <div>
      <label className={labelCls} htmlFor="commission-3d">3D generator</label>
      <select id="commission-3d" value={selected} onChange={e => patchForm(['production', 'model3dTarget'], e.target.value)} className={inputCls}>
        <option value="">{loading ? 'Loading…' : 'Choose a local 3D generator'}</option>
        {selected && !targets.some(t => t.id === selected) && <option value={selected}>{selected} (unavailable)</option>}
        {targets.map(t => <option key={t.id} value={t.id} disabled={!readyTarget(t)}>{t.label}{readyTarget(t) ? '' : ' (unavailable)'}</option>)}
      </select>
      {error && <ListLoadError what="3D generators" error={error} onRetry={reload} />}
      {!loading && !error && !targets.some(readyTarget) && <p className="text-xs text-port-warning">No compatible generator is ready on this machine.</p>}
    </div>
  );
}

const displayName = (rows, id) => rows.find(row => row.id === id)?.name || id;
const renderName = (pin, models) => pin?.modelId ? displayName(models, pin.modelId) : pin?.mode && pin.mode !== 'auto' ? pin.mode : 'default renderer';

export default function CommissionBuilder({ form, patchForm, chooseUniverse, lists, models, cards }) {
  const { generation, production, targetAbility: ability, styleSource, assignment } = form;
  const { subjects, destination } = production;
  const output = destinationFor(destination);
  const video = ability === 'video' || ability === 'music-video';
  const fields = GENERATION_FIELDS_BY_ABILITY[ability];
  const options = key => fields?.find(f => f.key === key)?.options || [];
  const count = fields?.find(f => f.key === 'episodeCount' || (f.key === 'imageCount' && !output?.single));
  const visual = usesProduction(form);
  const { sheets } = productionCounts(production);
  const { universeId, moodBoardChoice } = styleSource;
  const selectOutput = value => {
    const project = destinationFor(value);
    const next = project?.ability || value;
    const settings = mergeGenerationForAbility(next, generation);
    if (project?.single) settings.imageCount = 1;
    patchForm(['generation'], settings);
    patchForm(['production', 'destination'], project ? value : '');
    if (next === 'video' && sheets) patchForm(['production', 'openingFrame'], true);
    patchForm(['targetAbility'], next);
  };
  const label = output?.label || (ability === 'music-video' ? 'Music video clip' : ABILITY_OPTIONS.find(o => o.id === ability)?.label);
  const board = moodBoardChoice === BOARD_NONE ? 'no board' : moodBoardChoice === BOARD_FOLLOW_UNIVERSE
    ? universeId ? 'linked board' : 'choose a board' : displayName(lists.boards, moodBoardChoice);
  const renderer = { mode: generation[ability + 'Mode'], modelId: generation[ability + 'ModelId'] };
  const castSheets = subjects.some(s => s.type === 'character' && s.sheet);
  const pin = production.castSheets.mode === 'inherit' ? production.references : production.castSheets;
  return (
    <section aria-label="Commission builder" className="min-w-0 space-y-3 rounded-xl border border-port-accent/25 bg-port-card p-4">
      <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">On each run</h3>
      <div className="space-y-2 text-[15px] leading-10 text-port-text">
        <p>Make {ability !== 'music' && destination !== 'playing' && 'a new '}<Choice label="Creative output" value={destination || ability} display={label} onChange={selectOutput}>
          <optgroup label="Projects">
            {Object.entries(COMMISSION_DESTINATIONS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}
            <option value="series">Series</option>
          </optgroup>
          <optgroup label="Media">
            {ABILITY_OPTIONS.filter(o => o.id !== 'series').map(o => <option key={o.id} value={o.id}>{o.id === 'music-video' ? 'Music video clip' : o.label}</option>)}
          </optgroup>
        </Choice>
        {video && <> lasting <Choice label="Clip length" value={generation.durationMode === 'auto' ? 'auto' : String(generation.targetDurationSeconds)}
          display={generation.durationMode === 'auto' ? 'director’s choice' : `${generation.targetDurationSeconds} sec`}
          onChange={seconds => {
            patchForm(['generation', 'durationMode'], seconds === 'auto' ? 'auto' : 'manual');
            if (seconds === 'custom') requestAnimationFrame(() => document.getElementById('commission-gen-targetDurationSeconds')?.focus());
            else if (seconds !== 'auto') patchForm(['generation', 'targetDurationSeconds'], Number(seconds));
          }}>
          <option value="auto">Director’s choice</option>
          {[...new Set([5, 6, 8, 10, 15, 30, 60, Number(generation.targetDurationSeconds)])].filter(n => n > 0).sort((a, b) => a - b).map(n => <option key={n} value={n}>{n} sec</option>)}
          <option value="custom">Other length…</option>
        </Choice></>}
        {count && <> with <Choice label="Output count" display={`${generation[count.key]} ${ability === 'series' ? 'episode' : 'image'}${Number(generation[count.key]) === 1 ? '' : 's'}`}
          value={generation[count.key]} onChange={v => patchForm(['generation', count.key], Number(v))}>
          {Array.from({ length: count.max }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
        </Choice></>}
        {visual && <> in <Choice label="Frame shape" display={generation.aspectRatio} value={generation.aspectRatio} onChange={v => patchForm(['generation', 'aspectRatio'], v)}>
          {options('aspectRatio').map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </Choice></>}
        {qualityReach(ability, generation).shown && <> at <Choice label="Render quality" value={generation.quality} display={`${generation.quality} quality`} onChange={v => patchForm(['generation', 'quality'], v)}>
          {options('quality').map(([id, name]) => <option key={id} value={id}>{name} quality</option>)}
        </Choice></>}
        {' '}set in <Choice label="Setting" display={universeId ? displayName(lists.universes, universeId) : 'choose a universe'} value={universeId} onChange={chooseUniverse}>
          <option value="">No universe</option>
          {lists.universes.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
        </Choice>.</p>
        {visual && subjects.map((s, i) => {
          const library = libraryForType(s.type);
          const name = s.source === 'existing' ? cards[s.ingredientId]?.name || library.singular : `${s.count} new ${Number(s.count) === 1 ? library.singular : library.singular + 's'}`;
          return <p key={s.ingredientId || i}>{s.source === 'existing' ? 'Use' : 'Design'} <Edit field={`commission-subject-${i}-direction`}>{name}</Edit>
            {s.sampleBoardId && <> guided by {s.count > 1 ? 'one random pin each' : 'a random pin'} from <Edit field={`commission-subject-${i}-board`}>{displayName(lists.boards, s.sampleBoardId)}</Edit></>}
            {s.source === 'new' && <> and save to {library.label}</>}{s.source === 'temporary' && ' for this run only'}.</p>;
        })}
        {visual && !subjects.length && <p><Edit field="commission-add-subject">Add cast, environments or objects</Edit></p>}
        <p>Take {video ? 'cinematography' : 'style'} cues from <Choice label="Style board" display={board} value={moodBoardChoice} onChange={v => patchForm(['styleSource', 'moodBoardChoice'], v)}>
          <option value={BOARD_FOLLOW_UNIVERSE}>Universe’s linked board</option>
          <option value={BOARD_NONE}>No mood board</option>
          {lists.boards.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}
        </Choice>.
          {' '}Write with <Edit field="commission-writer">{assignment.model || assignment.providerId || 'default writer'}</Edit>.</p>
        {visual && subjects.some(s => s.source !== 'existing') && <p>Design subjects with <Edit field="commission-design">{form.design.model || form.design.providerId || assignment.model || assignment.providerId || 'same writer'}</Edit>.</p>}
        {visual && <p>
          {castSheets && <>Cast sheets with <Edit field="commission-gen-castSheets">{renderName(pin, models.image)}</Edit>. </>}
          {(production.openingFrame && video || subjects.some(s => s.sheet && s.type !== 'character')) && <>References with <Edit field="commission-gen-references">{renderName(production.references, models.image)}</Edit>. </>}
          Render with <Edit field={`commission-gen-${ability}Mode`}>{renderName(renderer, models[ability])}</Edit>.
        </p>}
      </div>
      {output && <p className="border-t border-port-border pt-3 text-xs text-port-text-muted">{output.outcome}</p>}
      {destination === 'music-video-project' && <SongPicker key={production.trackId} trackId={production.trackId} patchForm={patchForm} />}
      {destination === 'image-to-3d' && <Model3dPicker production={production} patchForm={patchForm} />}
    </section>
  );
}

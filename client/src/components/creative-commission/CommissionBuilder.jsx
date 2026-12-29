/** Build the output phrase from the actual generation fields, including their validation and limits. */
import { useCallback } from 'react';
import CodeSongLibrary from '../music/studio/CodeSongLibrary.jsx';
import { getTrack, searchTrackSummaries } from '../../services/apiTracks.js';
import useListResource from '../../hooks/useListResource.js';
import { COMMISSION_DESTINATIONS, destinationFor } from '../../../../server/lib/creative/commissionProduction.js';
import { HOSTED_CHOSEN_SECONDS_MAX } from '../../../../server/lib/creative/creativeCommissionSpec.js';
import { videoFormatIssue } from '../../../../server/lib/video/videoFormats.js';
import useImageTo3dTargets from '../../hooks/useImageTo3dTargets.js';
import ListLoadError from '../ui/ListLoadError';
import { libraryForType } from '../../lib/creativeLibraries.js';
import { ABILITY_OPTIONS, BOARD_FOLLOW_UNIVERSE, BOARD_NONE, usesProduction, GENERATION_FIELDS_BY_ABILITY, qualityReach, inputCls, labelCls, mergeGenerationForAbility, productionCounts } from './commissionForm.js';
import { BookOpen, Box, ChevronDown, Clapperboard, Clock, Image, Layers, Music, Palette, Sparkles, Video } from '../icons';

const icons = {
  image: Image, video: Video, storyboard: Layers, music: Music, 'music-video': Music, series: Layers, film: Clapperboard,
  'music-video-project': Music, 'image-to-3d': Box, 'blender-model': Box, 'mood-board': Palette, loom: BookOpen, story: BookOpen,
};
const isDuration = field => field.key === 'durationMode' || field.key === 'targetDurationSeconds';
const neutral = 'border-port-border bg-port-bg text-port-text';
const token = 'inline-flex min-w-0 max-w-full min-h-8 items-center gap-1.5 rounded-md border px-2 text-xs font-medium focus-within:ring-2 focus-within:ring-port-accent pointer-coarse:min-h-11';

function Choice({ label, value, display, onChange, children, icon: Icon, ratio, primary, joined }) {
  return (
    <span className={`${token} relative hover:border-port-accent/60 ${primary ? 'bg-port-accent/10 border-port-accent/40 text-port-accent-text' : neutral} ${joined ? 'rounded-r-none border-r-0' : ''}`}>
      {Icon && <Icon size={15} aria-hidden="true" className="shrink-0" />}
      {ratio && <span aria-hidden="true" className={`shrink-0 rounded-[2px] border border-current ${ratio === '1:1' ? 'size-3' : ratio === '9:16' ? 'h-4 w-2.5' : 'h-2.5 w-4'}`} />}
      {display && <span aria-hidden="true" className="truncate">{display}</span>}
      <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
      <select className="absolute inset-0 h-full w-full cursor-pointer opacity-0" aria-label={label} title={display ? `${label} · ${display}` : label} value={value} onChange={e => onChange(e.target.value)}>
        {children}
      </select>
    </span>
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

function GenerationField({ field, value, limit, change }) {
  const { key, label, type, options } = field;
  const id = `commission-gen-${key}`;
  const duration = key === 'durationMode';
  if (type === 'number') {
    const units = { imageCount: 'image', episodeCount: 'episode' };
    const unit = units[key];
    return (
      <label className={`${token} ${neutral} ${key === 'targetDurationSeconds' ? 'rounded-l-none pl-0' : ''}`} htmlFor={id}>
        <input type="number" id={id} aria-label={label} title={label} className={`bg-transparent text-right tabular-nums focus:outline-hidden ${unit ? 'w-8' : 'w-12'}`}
          min={field.min} max={limit?.seconds ?? field.max} value={value} onChange={e => change(key, e.target.value)}
          aria-invalid={!!limit?.seconds && Number(value) > limit.seconds || undefined} aria-describedby={limit ? `${id}-limit` : undefined} />
        <span className="text-port-text-muted">{unit ? unit + (Number(value) === 1 ? '' : 's') : 'sec'}</span>
      </label>
    );
  }
  return (
    <Choice label={label} value={value} icon={duration ? Clock : key === 'quality' ? Sparkles : null}
      ratio={key === 'aspectRatio' && value}
      joined={duration && value !== 'auto'}
      display={duration ? value === 'auto' ? 'Auto length' : '' : options.find(([id]) => id === value)?.[1]}
      onChange={next => {
        if (duration && Number(next)) {
          change('durationMode', 'manual');
          change('targetDurationSeconds', Number(next));
        } else change(key, next);
      }}>
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      {duration && [5, 6, 8, 10, 15, 30, 60].map(n => <option key={n} value={n}>{n} sec</option>)}
    </Choice>
  );
}

const outputLabel = (output, ability) => output?.label || (ability === 'music-video' ? 'Music video clip' : ABILITY_OPTIONS.find(o => o.id === ability)?.label);

// A readable review of the selections only. The server builds the actual prompts at run time.
export function CommissionBrief({ form, lists, cards, choices }) {
  const { production, targetAbility, generation, styleSource, brief } = form;
  const visual = usesProduction(form);
  const { universeId, moodBoardChoice } = styleSource;
  const universe = lists.universes.find(u => u.id === universeId)?.name || 'unavailable universe';
  const board = id => lists.boards.find(b => b.id === id)?.name || 'unavailable board';
  const style = moodBoardChoice === BOARD_FOLLOW_UNIVERSE ? universeId && 'the linked board' : moodBoardChoice !== BOARD_NONE && board(moodBoardChoice);
  const format = [
    outputLabel(destinationFor(production.destination), targetAbility),
    generation.durationMode === 'auto' ? 'Auto length' : generation.targetDurationSeconds && `${generation.targetDurationSeconds} sec`,
    generation.lengthSeconds && `${generation.lengthSeconds} sec`,
    generation.episodeCount && `${generation.episodeCount} episode${Number(generation.episodeCount) === 1 ? '' : 's'}`,
    generation.imageCount && `${generation.imageCount} image${Number(generation.imageCount) === 1 ? '' : 's'}`,
    generation.aspectRatio, qualityReach(targetAbility, generation).shown && generation.quality,
  ];
  return (
    <section aria-label="Brief preview" className="space-y-2 rounded-lg border border-port-accent/30 bg-port-accent/5 p-3 text-sm leading-5 wrap-anywhere text-port-text">
      <h3 className="font-semibold">{format.filter(Boolean).join(' · ')}</h3>
      <p className="whitespace-pre-wrap">{brief.intent}</p>
      {(universeId || style || brief.genre || brief.styleSpec) && <p>
        {universeId && <>{visual && production.fileInUniverse ? 'Follow canon and save new work in' : 'Use the style of'} <strong>{universe}</strong>. </>}
        {style && <>Take {generation.durationMode ? 'cinematography' : 'style'} cues from <strong>{style}</strong>. </>}
        {[brief.genre, brief.styleSpec].filter(Boolean).join(' · ')}
      </p>}
      {visual && production.subjects.map((subject, index) => {
        const { singular, label } = libraryForType(subject.type);
        return (
          <p key={subject.ingredientId || index}>
            {subject.source === 'existing' ? <>Use <strong>{cards[subject.ingredientId]?.name || singular}</strong></>
              : <>Design <strong>{subject.count} new {singular}{Number(subject.count) !== 1 && 's'}</strong></>}
            {subject.sampleBoardId && <> using one random pin each from <strong>{board(subject.sampleBoardId)}</strong></>}
            {subject.source === 'new' && <> and save to {label}</>}{subject.source === 'temporary' && ' for this run only'}.
            {subject.sheet && ' Render a sheet for each.'} {subject.direction}
          </p>
        );
      })}
      {visual && targetAbility === 'video' && production.openingFrame && <p>Start the video from a rendered opening frame.</p>}
      <p className="text-xs text-port-text-muted">
        Writer · {choices.writer}{choices.designer && <> / Design · {choices.designer}</>}
        {choices.stages.map(stage => <span key={stage.id}> / {stage.label} · {stage.value}</span>)}
      </p>
    </section>
  );
}

export default function CommissionBuilder({ form, patchForm, limits, warning }) {
  const { generation, production, targetAbility: ability } = form;
  const { destination } = production;
  const output = destinationFor(destination);
  const { sheets } = productionCounts(production);
  const quality = qualityReach(ability, generation);
  const fields = GENERATION_FIELDS_BY_ABILITY[ability].filter(field => field.type !== 'backend'
    && (field.key !== 'quality' || quality.shown)
    && (field.key !== 'imageCount' || !output?.single)
    && (field.key !== 'targetDurationSeconds' || generation.durationMode !== 'auto'));
  const control = field => (
    <GenerationField key={field.key} field={field} value={generation[field.key] ?? ''} limit={limits[field.key]}
      change={(key, v) => patchForm(['generation', key], v)} />
  );
  const formatIssue = generation.aspectRatio && videoFormatIssue(generation.videoMode, generation.aspectRatio, {
    textOnly: ability !== 'video' || !production.openingFrame, modelId: generation.videoModelId,
  });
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
  return (
    <section aria-label="Commission builder" className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5 text-sm text-port-text">
        <span>Make</span>
        <Choice primary icon={icons[destination || ability] || Layers} label="Creative output" value={destination || ability} display={outputLabel(output, ability)} onChange={selectOutput}>
          <optgroup label="Projects">
            {Object.entries(COMMISSION_DESTINATIONS).map(([id, item]) => <option key={id} value={id}>{item.label}</option>)}
            <option value="series">Series</option>
          </optgroup>
          <optgroup label="Media">
            {ABILITY_OPTIONS.filter(o => o.id !== 'series').map(o => <option key={o.id} value={o.id}>{o.id === 'music-video' ? 'Music video clip' : o.label}</option>)}
          </optgroup>
        </Choice>
        {generation.durationMode && <span className="inline-flex">{fields.filter(isDuration).map(control)}</span>}
        {fields.filter(f => !isDuration(f)).map(control)}
      </div>
      {output && <p className="text-xs text-port-text-muted">{output.outcome}</p>}
      {destination === 'music-video-project' && <SongPicker key={production.trackId} trackId={production.trackId} patchForm={patchForm} />}
      {destination === 'image-to-3d' && <Model3dPicker production={production} patchForm={patchForm} />}
      {fields.map(({ key }) => limits[key] && (
        <p key={key} id={`commission-gen-${key}-limit`} role="status" className={`text-xs ${limits[key].seconds && Number(generation[key]) > limits[key].seconds ? 'text-port-error' : 'text-port-text-muted'}`}>{limits[key].text}</p>
      ))}
      {formatIssue && <p role="status" className="text-xs text-port-warning">{formatIssue}</p>}
      {warning && <p className="text-xs text-port-warning">{warning}</p>}
      {((quality.shown && quality.partly) || generation.durationMode === 'auto') && (
        <div className="flex flex-wrap gap-x-2 text-xs text-port-text-muted">
          {quality.shown && quality.partly && <span>Cloud backends ignore Quality.</span>}
          {generation.durationMode === 'auto' && <span>Auto length is at most {HOSTED_CHOSEN_SECONDS_MAX} seconds on a cloud backend.</span>}
        </div>
      )}
    </section>
  );
}

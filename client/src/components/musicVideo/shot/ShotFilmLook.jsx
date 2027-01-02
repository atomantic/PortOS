import { sortByLabel } from '../../../lib/sortByLabel.js';
import { useState } from 'react';
import { SlidersHorizontal } from '../../icons';
import FilmLookControls from '../../media/FilmLookControls.jsx';
import FilmLookPresetOptions from '../../media/FilmLookPresetOptions.jsx';
import FilmLookPreview from '../../media/FilmLookPreview.jsx';
import TemplateEffectsControls from '../TemplateEffectsControls.jsx';
import useFilmLookPresets from '../../../hooks/useFilmLookPresets.js';
import { FILM_LOOK_PRESETS, filmLookPreset, isFilmLookNeutral, normalizeFilmLook, sameFilmLook } from '../../../lib/filmLook.js';
import { formatCount } from '../../../lib/formatters.js';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { shotCamera } from '../../../../../server/lib/musicVideo/musicVideoFilmLook.js';

const BUTTON = 'inline-flex min-h-[44px] items-center gap-1 rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs hover:bg-port-border/40 pointer-fine:sm:min-h-0';
const presetLabel = (look) => (isFilmLookNeutral(look) ? 'Clean' : FILM_LOOK_PRESETS.find((p) => p.id === look?.preset)?.label || 'Custom');

/**
 * Shot look controls shared by Music Video (composed footage & composition documents)
 * and Film projects (`scopeLabel="Film"` + `sampleSrc` from the shot's take still).
 * `onPreview({ filmLook })` shows a look while it is tuned. It ends with `onChange`, or with `onPreview(null)` when nothing changed.
 */
export default function ShotFilmLook({ project, scene, onChange, fieldId, scopeLabel = 'Video', sampleSrc = null, onPreview = null }) {
  const saved = useFilmLookPresets();
  const savedLooks = saved.presets;
  const [tuning, setTuning] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [shakeDraft, setShakeDraft] = useState(null);
  // Another shot closes Tune and drops a draft. Reset while rendering, not in an effect: a mount
  // effect that has not flushed yet runs after a first quick click and closes Tune again.
  const [shownScene, setShownScene] = useState(scene.sceneId);
  if (shownScene !== scene.sceneId) {
    setShownScene(scene.sceneId);
    setTuning(null);
    setHovered(null);
    setShakeDraft(null);
  }
  const ownLook = scene.filmLook ? normalizeFilmLook(scene.filmLook) : null;
  const videoLook = normalizeFilmLook(project.filmLook);
  const camera = shotCamera(project, scene);
  const cameraLook = camera?.filmLook != null ? normalizeFilmLook(camera.filmLook) : null;
  const followLook = cameraLook != null ? cameraLook : videoLook;
  const savedMatch = ownLook && !FILM_LOOK_PRESETS.some((p) => p.id === ownLook.preset)
    ? savedLooks.find((preset) => sameFilmLook(preset.look, ownLook)) : null;
  // Frame shake is the look's gate weave, shown on its own so a shaking frame is never hidden behind Tune.
  // Setting it on a shot that follows the project gives the shot its own copy of the look, as Tune does.
  const shownLook = ownLook || followLook;
  const shake = shownLook?.weave ?? 0;
  const shakeShown = shakeDraft ?? shake;
  const shakenLook = (weave) => normalizeFilmLook({ ...(shownLook || filmLookPreset('none')), weave, preset: 'custom' });
  const commitShake = (value) => {
    if (shakeDraft == null) return;
    setShakeDraft(null);
    if (value === shake) { onPreview?.(null); return; }
    const look = shakenLook(value);
    setTuning((open) => (open ? look : null));
    onChange({ filmLook: look });
  };
  const scopeLower = scopeLabel.toLowerCase();
  const shakeSource = ownLook ? 'This shot\'s look' : cameraLook != null ? 'From this camera\'s look' : `From the ${scopeLower}'s look`;
  const lookValue = ownLook ? (FILM_LOOK_PRESETS.some((p) => p.id === ownLook.preset) ? ownLook.preset : savedMatch ? `saved:${savedMatch.id}` : 'own') : 'video';
  const resolvedSample = sampleSrc || scenePosterSrc(scene, project?.scenes);

  const pickLook = (value) => {
    setTuning(null);
    setHovered(null);
    if (value === 'video') onChange({ filmLook: null });
    else if (value === 'keep') onChange({ filmLook: videoLook || filmLookPreset('none') });
    else if (value.startsWith('saved:')) {
      const preset = savedLooks.find((entry) => `saved:${entry.id}` === value);
      if (preset) onChange({ filmLook: normalizeFilmLook({ ...preset.look, preset: 'custom' }) });
    } else if (value !== 'own') onChange({ filmLook: filmLookPreset(value) });
  };
  return (
    <div className="space-y-2" aria-label="Shot film look">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={fieldId('film-look')} className="text-[11px] text-port-text-muted">Film look</label>
        <select id={fieldId('film-look')} value={lookValue} onChange={(e) => pickLook(e.target.value)}
          className="min-h-[44px] w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1 text-xs pointer-fine:sm:min-h-0">
          <option value="video">{cameraLook != null ? 'This camera\'s look' : `${scopeLabel}'s look`} ({presetLabel(followLook)})</option>
          {!ownLook && <option value="keep">Keep the {scopeLower}&apos;s look on this shot</option>}
          {lookValue === 'own' && <option value="own">This shot&apos;s look ({presetLabel(ownLook)})</option>}
          <FilmLookPresetOptions />
          {savedLooks.length > 0 && (
            <optgroup label="Your looks">
              {sortByLabel(savedLooks, (preset) => preset.label).map((preset) => <option key={preset.id} value={`saved:${preset.id}`}>{preset.label}</option>)}
            </optgroup>
          )}
        </select>
        <button type="button" className={BUTTON} aria-expanded={!!tuning}
          onClick={() => {
            setHovered(null);
            setTuning((open) => (open ? null : ownLook || followLook || filmLookPreset('none')));
          }}>
          <SlidersHorizontal size={12} aria-hidden="true" /> {tuning ? 'Done' : 'Tune'}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor={fieldId('frame-shake')} className="text-[11px] text-port-text-muted">Frame shake</label>
        <input id={fieldId('frame-shake')} type="range" min={0} max={1} step={0.01} value={shakeShown}
          title="The film look's gate weave: the picture jitters a few pixels. Off unless you turn it on."
          onChange={(e) => { const weave = Number(e.target.value); setShakeDraft(weave); onPreview?.({ filmLook: shakenLook(weave) }); }}
          onPointerUp={(e) => commitShake(Number(e.currentTarget.value))}
          onKeyUp={(e) => commitShake(Number(e.currentTarget.value))}
          onBlur={(e) => commitShake(Number(e.currentTarget.value))}
          className="min-h-[44px] min-w-16 max-w-48 flex-1 accent-port-accent pointer-fine:sm:min-h-0" />
        <span className="w-10 text-right text-xs tabular-nums">{shakeShown === 0 ? 'Off' : `${formatCount(Math.round(shakeShown * 100))}%`}</span>
        <span className="text-[11px] text-port-text-muted">{shakeSource}</span>
      </div>
      {project.composition?.mode === 'document' && <TemplateEffectsControls key={scene.sceneId} project={project} scene={scene} onCommit={onChange} />}
      {tuning && (
        // This shot's own look, slider by slider, on its still: subtle fixes
        // (a little haze on one clean shot) without a whole preset.
        <div className="space-y-2" aria-label="Tune this shot's look" role="group">
          {resolvedSample && (
            <FilmLookPreview
              src={resolvedSample}
              alt="This shot"
              look={hovered?.look || tuning}
              previewLabel={hovered?.label || null}
              showControls
              className="flex items-center justify-center overflow-hidden rounded bg-black [&_img]:max-h-[30dvh]"
            />
          )}
          <FilmLookControls
            look={tuning}
            compact
            saved={saved}
            previewSrc={resolvedSample}
            onPreview={(previewLook, label) => setHovered(previewLook ? { look: previewLook, label } : null)}
            onChange={(look) => { setTuning(look); onPreview?.({ filmLook: look }); }}
            onCommit={(look) => { setTuning(look); onChange({ filmLook: look }); }}
          />
        </div>
      )}
    </div>
  );
}

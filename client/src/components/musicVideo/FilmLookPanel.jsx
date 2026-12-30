import { useId, useMemo, useState } from 'react';
import { Aperture } from '../icons';
import FilmLookControls from '../media/FilmLookControls.jsx';
import FilmLookPreview from '../media/FilmLookPreview.jsx';
import TemplateEffectsControls from './TemplateEffectsControls.jsx';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
import { filmTimeline } from '../../../../server/lib/musicVideo/filmTimeline.js';
import useFilmPlayheadFrame, { useFilmClock, usePlayheadScene } from '../../hooks/useFilmPlayheadFrame.js';
import { useStickyTopOffset } from '../../hooks/useStickyTopOffset';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { scenePosterSrc } from '../../lib/musicVideoPreview.js';

const dockedPreviewElement = () => (typeof document === 'undefined' ? null : document.querySelector('[data-preview-picture]'));

// The look on the playhead frame or a chosen shot's still/poster, right above the sliders:
// a single SVG filter evaluation per change, which a phone can afford where a playing video can't.
function ShotSample({ shots, sample, src, onPick, look, previewLabel = null }) {
  const selectId = useId();
  const stickyPreviewRef = useStickyTopOffset(Boolean(src));
  if (!src) return null;
  return (
    <div ref={stickyPreviewRef} className="sticky top-0 z-10 space-y-1 bg-port-card pb-1">
      {shots.length > 0 && sample && (
        <div className="flex items-center gap-2 text-xs">
          <label htmlFor={selectId} className="text-port-text-muted">Sample</label>
          <select id={selectId} value={sample.scene.sceneId} onChange={(event) => onPick(event.target.value)}
            className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0">
            {shots.map(({ scene, number }) => (
              <option key={scene.sceneId} value={scene.sceneId}>Shot {number}{scene.sectionLabel ? ` · ${scene.sectionLabel}` : ''}</option>
            ))}
          </select>
        </div>
      )}
      <FilmLookPreview
        src={src}
        alt={sample ? `Shot ${sample.number}` : 'Playhead frame'}
        look={look}
        previewLabel={previewLabel}
        showControls
        className="flex items-center justify-center overflow-hidden rounded bg-black [&_img]:max-h-[30dvh]"
      />
    </div>
  );
}

/**
 * The project's finishing film look: the filter the docked preview (the
 * composition document or the storyboard animatic) and the final render can be
 * viewed through (lib/filmLook.js). Slider moves update the local project
 * (`onEditLocal`); releasing a control saves (`onSave`). Source footage
 * and generated images stay unchanged: a document render draws through the
 * filter, a footage render gets it as a finishing pass over the finished cut,
 * and a still is baked only from Film look in the image viewer.
 */
export default function FilmLookPanel({ project, activeSceneId = null, posters = null, songClock = null, onEditLocal, onSave }) {
  const saved = useFilmLookPresets();
  const overscanId = useId();
  const documentMode = project.composition?.mode === 'document';
  const on = !isFilmLookNeutral(project.filmLook);
  const overscan = Number.isFinite(project.overscan) && project.overscan > 0 ? project.overscan : 0;
  // The draft stays as typed until blur, so a value like 4.5 is not rounded away mid-keystroke.
  const [overscanDraft, setOverscanDraft] = useState(null);
  const [pickedId, setPickedId] = useState(null);
  const [hovered, setHovered] = useState(null);
  const scenes = project.scenes || [];
  const shots = useMemo(
    () => scenes
      .map((scene, index) => ({
        scene,
        number: index + 1,
        src: posters?.get(scene.sceneId) ?? scenePosterSrc(scene, scenes),
      }))
      .filter(({ src }) => Boolean(src)),
    [scenes, posters],
  );
  const filmClock = useFilmClock(songClock, filmTimeline(project).songStartSec);
  const playheadHit = usePlayheadScene(scenes, filmClock, activeSceneId, Boolean(songClock));
  const followId = pickedId || playheadHit?.scene?.sceneId || activeSceneId;
  const sample = shots.find(({ scene }) => scene.sceneId === followId) || shots[0] || null;
  const livePlayheadSrc = useFilmPlayheadFrame({
    container: dockedPreviewElement,
    fallbackSrc: sample?.src || null,
    songClock: filmClock,
    active: Boolean(songClock) && !pickedId,
    revision: playheadHit?.scene?.sceneId || '',
  });
  const sampleSrc = pickedId ? (sample?.src || null) : (livePlayheadSrc || sample?.src || null);

  const commitOverscan = (raw) => {
    setOverscanDraft(null);
    const n = Number(raw);
    const next = Number.isFinite(n) && n > 0 ? Math.min(8, Math.round(n * 100) / 100) : null;
    onEditLocal({ overscan: next });
    onSave({ overscan: next });
  };
  return (
    <section aria-label="Film look" className="space-y-2 border-t border-port-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium"><Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look</h3>
        <span className="text-xs text-port-text-muted">{on ? 'Applied to the final render' : 'Off'}</span>
      </div>
      <p className="text-xs text-port-text-muted">Turn on Film look in the composition or storyboard preview to see it while editing.</p>
      {!documentMode && (
        <p className="text-xs text-port-text-muted">Applied as a finishing pass after the cut is encoded, so the clips themselves never change.</p>
      )}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label htmlFor={overscanId} className="text-port-text-muted">Overscan</label>
        <input id={overscanId} type="number" min={0} max={8} step={0.5} value={overscanDraft ?? String(overscan)}
          onChange={(event) => setOverscanDraft(event.target.value)}
          onBlur={(event) => commitOverscan(event.target.value)}
          className="w-20 min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0" />
        <span className="text-port-text-muted">% of each edge, cropped before the matte and the look</span>
      </div>
      {documentMode && <TemplateEffectsControls project={project} onChange={onEditLocal} onCommit={(patch) => { onEditLocal(patch); onSave(patch); }} />}
      <ShotSample shots={shots} sample={sample} src={sampleSrc} onPick={setPickedId} look={hovered?.look || project.filmLook} previewLabel={hovered?.label || null} />
      <FilmLookControls
        look={project.filmLook}
        compact
        saved={saved}
        previewSrc={sampleSrc}
        onPreview={(previewLook, label) => setHovered(previewLook ? { look: previewLook, label } : null)}
        onChange={(look) => onEditLocal({ filmLook: look })}
        onCommit={(look) => onSave({ filmLook: isFilmLookNeutral(look) ? null : look })}
      />
    </section>
  );
}

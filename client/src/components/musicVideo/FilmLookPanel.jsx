import { useMemo } from 'react';
import { Aperture } from '../icons';
import FilmLookStudio from '../media/FilmLookStudio.jsx';
import OverscanField from './OverscanField.jsx';
import TemplateEffectsControls from './TemplateEffectsControls.jsx';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
import { filmTimeline } from '../../../../server/lib/musicVideo/filmTimeline.js';
import useFilmPlayheadFrame, { useFilmClock, usePlayheadScene } from '../../hooks/useFilmPlayheadFrame.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';
import { scenePosterSrc } from '../../lib/musicVideoPreview.js';
import { shotFilmLook } from '../../../../server/lib/musicVideo/musicVideoFilmLook.js';

const dockedPreviewElement = () => (typeof document === 'undefined' ? null : document.querySelector('[data-preview-picture]'));

// The render picks each shot's look with `shotFilmLook`, so a look can apply while the video has none.
const lookSummary = (project) => {
  if (!isFilmLookNeutral(project.filmLook)) return 'Applied to the final render';
  return (project.scenes || []).some((scene) => shotFilmLook(project, scene)) ? 'On for some shots' : 'Off';
};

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
  const documentMode = project.composition?.mode === 'document';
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
  const samples = useMemo(
    () => shots.map(({ scene, number, src }) => ({
      id: scene.sceneId,
      label: `Shot ${number}${scene.sectionLabel ? ` · ${scene.sectionLabel}` : ''}`,
      src,
    })),
    [shots],
  );
  const filmClock = useFilmClock(songClock, filmTimeline(project).songStartSec);
  const playheadHit = usePlayheadScene(scenes, filmClock, activeSceneId, Boolean(songClock));
  const followId = playheadHit?.scene?.sceneId || activeSceneId;
  const followed = shots.find(({ scene }) => scene.sceneId === followId) || shots[0] || null;
  const livePlayheadSrc = useFilmPlayheadFrame({
    container: dockedPreviewElement,
    fallbackSrc: followed?.src || null,
    songClock: filmClock,
    active: Boolean(songClock),
    revision: playheadHit?.scene?.sceneId || '',
  });

  return (
    <section aria-label="Film look" className="space-y-2 border-t border-port-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium"><Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look</h3>
        <span className="text-xs text-port-text-muted">{lookSummary(project)}</span>
      </div>
      <p className="text-xs text-port-text-muted">Turn on Film look in the composition or storyboard preview to see it while editing.</p>
      {!documentMode && (
        <p className="text-xs text-port-text-muted">Applied as a finishing pass after the cut is encoded, so the clips themselves never change.</p>
      )}
      <OverscanField
        value={project.overscan}
        hint="% of each edge, cropped before the matte and the look"
        onCommit={(overscan) => { onEditLocal({ overscan }); onSave({ overscan }); }}
      />
      {documentMode && <TemplateEffectsControls project={project} onChange={onEditLocal} onCommit={(patch) => { onEditLocal(patch); onSave(patch); }} />}
      <FilmLookStudio
        samples={samples}
        playheadSrc={livePlayheadSrc || followed?.src || null}
        playheadLabel={followed ? `Shot ${followed.number}` : null}
        look={project.filmLook}
        presets={saved}
        onChange={(look) => onEditLocal({ filmLook: look })}
        onCommit={(look) => onSave({ filmLook: isFilmLookNeutral(look) ? null : look })}
      />
    </section>
  );
}

import { useMemo } from 'react';
import { Aperture } from '../icons';
import FilmLookStudio from '../media/FilmLookStudio.jsx';
import FilmSaveError from './FilmSaveError.jsx';
import ShotFilmLook from '../musicVideo/shot/ShotFilmLook.jsx';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
import { FRAME_ASPECTS, FRAME_HEIGHTS, frameSize } from '../../../../server/lib/film/filmFrame.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';

/**
 * Film Editor's docked Film Look studio panel: shares presets, photochemical controls,
 * visual thumbnail previews over the live playhead frame or take still, before/after
 * split compare, and per-shot look overrides with the Music Video editor.
 */
export default function FilmLookStudioPanel({ project, shot, posters, playheadFrameSrc = null, finishing }) {
  const saved = useFilmLookPresets();

  const samples = useMemo(
    () => (project.scenes || [])
      .map((scene, index) => ({
        id: scene.sceneId,
        label: `Shot ${index + 1} · ${scene.sceneId}`,
        src: posters?.get(scene.sceneId) || null,
      }))
      .filter(({ src }) => Boolean(src)),
    [project.scenes, posters],
  );
  const activeShotPoster = shot ? posters?.get(shot.sceneId) || null : null;
  const on = !isFilmLookNeutral(finishing.filmLook);

  const frame = finishing.frame;
  const size = frameSize(frame);
  const field = 'min-h-7 rounded border border-port-border bg-port-bg px-1 text-xs pointer-coarse:min-h-11';

  return (
    <section aria-label="Film look" className="space-y-3">
      <fieldset className="flex flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg/40 p-2" disabled={!finishing.available}>
        <legend className="px-1 text-[11px] font-medium text-port-text">Frame format</legend>
        <label htmlFor="film-frame-aspect" className="text-[11px] text-port-text-muted">Aspect</label>
        <select id="film-frame-aspect" className={field} value={frame.aspect} onChange={(event) => finishing.saveFrame({ ...frame, aspect: event.target.value })}>
          {FRAME_ASPECTS.map((aspect) => <option key={aspect} value={aspect}>{aspect}</option>)}
        </select>
        <label htmlFor="film-frame-height" className="text-[11px] text-port-text-muted">Height</label>
        <select id="film-frame-height" className={field} value={frame.height} onChange={(event) => finishing.saveFrame({ ...frame, height: Number(event.target.value) })}>
          {FRAME_HEIGHTS.map((height) => <option key={height} value={height}>{height}p</option>)}
        </select>
        <span className="text-[11px] text-port-text-muted">{size.width}×{size.height}</span>
      </fieldset>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-port-text">
          <Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look
        </h3>
        <span className="text-[11px] text-port-text-muted">
          {on ? 'Active on film' : 'Clean'}
        </span>
      </div>

      <FilmSaveError label="Finishing" error={finishing.error} onRetry={finishing.retry} />

      {!finishing.available && (
        <p className="rounded border border-port-border bg-port-bg/60 px-2 py-1.5 text-[11px] text-port-text-muted">
          Save this draft in Writers Room to persist film look and per-shot finishing.
        </p>
      )}

      <FilmLookStudio
        samples={samples}
        playheadSrc={playheadFrameSrc || activeShotPoster}
        playheadLabel={shot ? `Shot ${shot.sceneId}` : null}
        look={finishing.filmLook}
        presets={saved}
        onChange={finishing.setFilmLookLocal}
        onCommit={finishing.available ? finishing.saveFilmLook : finishing.setFilmLookLocal}
      >
        {shot && finishing.available && (
          <div className="rounded border border-port-border bg-port-bg/40 p-2">
            <p className="mb-1.5 text-[11px] font-medium text-port-text">
              Override for shot {shot.sceneId}
            </p>
            <ShotFilmLook
              project={project}
              scene={shot}
              scopeLabel="Film"
              sampleSrc={playheadFrameSrc || activeShotPoster}
              fieldId={(field) => `film-shot-${shot.sceneId}-${field}`}
              onChange={(patch) => finishing.patchShot(shot.sceneId, patch)}
            />
          </div>
        )}
      </FilmLookStudio>
    </section>
  );
}

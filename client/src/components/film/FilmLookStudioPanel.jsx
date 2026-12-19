import { useMemo } from 'react';
import { Aperture } from '../icons';
import FilmLookStudio from '../media/FilmLookStudio.jsx';
import ShotFilmLook from '../musicVideo/shot/ShotFilmLook.jsx';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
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

  return (
    <section aria-label="Film look" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-port-text">
          <Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look
        </h3>
        <span className="text-[11px] text-port-text-muted">
          {on ? 'Active on film' : 'Clean'}
        </span>
      </div>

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

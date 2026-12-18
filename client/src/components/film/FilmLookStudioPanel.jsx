import { useId, useMemo, useState } from 'react';
import { Aperture } from '../icons';
import FilmLookControls from '../media/FilmLookControls.jsx';
import FilmLookPreview from '../media/FilmLookPreview.jsx';
import ShotFilmLook from '../musicVideo/shot/ShotFilmLook.jsx';
import useFilmLookPresets from '../../hooks/useFilmLookPresets.js';
import { isFilmLookNeutral } from '../../lib/filmLook.js';

/**
 * Film Editor's docked Film Look studio panel: shares presets, photochemical controls,
 * visual thumbnail previews, before/after split compare, and per-shot look overrides
 * with the Music Video editor.
 */
export default function FilmLookStudioPanel({ project, shot, posters, finishing }) {
  const saved = useFilmLookPresets();
  const selectId = useId();
  const [pickedId, setPickedId] = useState(null);
  const [hovered, setHovered] = useState(null);

  const sampleShots = useMemo(
    () => (project.scenes || [])
      .map((scene, index) => ({ scene, number: index + 1, src: posters?.get(scene.sceneId) || null }))
      .filter(({ src }) => Boolean(src)),
    [project.scenes, posters],
  );
  const sample = sampleShots.find(({ scene }) => scene.sceneId === (pickedId || shot?.sceneId)) || sampleShots[0] || null;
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

      {sample && (
        <div className="sticky top-0 z-10 space-y-1 bg-port-card pb-1">
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor={selectId} className="text-port-text-muted">Sample</label>
            <select
              id={selectId}
              value={sample.scene.sceneId}
              onChange={(event) => setPickedId(event.target.value)}
              className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0"
            >
              {sampleShots.map(({ scene, number }) => (
                <option key={scene.sceneId} value={scene.sceneId}>
                  Shot {number} · {scene.sceneId}
                </option>
              ))}
            </select>
          </div>
          <FilmLookPreview
            src={sample.src}
            alt={`Shot ${sample.scene.sceneId}`}
            look={hovered?.look || finishing.filmLook}
            previewLabel={hovered?.label || null}
            showControls
            className="flex items-center justify-center overflow-hidden rounded bg-black [&_img]:max-h-[28dvh]"
          />
        </div>
      )}

      {shot && finishing.available && (
        <div className="rounded border border-port-border bg-port-bg/40 p-2">
          <p className="mb-1.5 text-[11px] font-medium text-port-text">
            Override for shot {shot.sceneId}
          </p>
          <ShotFilmLook
            project={project}
            scene={shot}
            scopeLabel="Film"
            sampleSrc={activeShotPoster}
            fieldId={(field) => `film-shot-${shot.sceneId}-${field}`}
            onChange={(patch) => finishing.patchShot(shot.sceneId, patch)}
          />
        </div>
      )}

      <FilmLookControls
        look={finishing.filmLook}
        compact
        saved={saved}
        previewSrc={sample?.src || activeShotPoster || null}
        onPreview={(previewLook, label) => setHovered(previewLook ? { look: previewLook, label } : null)}
        onChange={finishing.setFilmLookLocal}
        onCommit={finishing.available ? finishing.saveFilmLook : finishing.setFilmLookLocal}
      />
    </section>
  );
}

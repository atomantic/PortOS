import { useId, useMemo, useState } from 'react';
import { Aperture, Film } from '../../icons';
import FilmLookControls from '../../media/FilmLookControls.jsx';
import FilmLookPreview from '../../media/FilmLookPreview.jsx';
import ShotFilmLook from '../shot/ShotFilmLook.jsx';
import TemplateEffectsControls from '../TemplateEffectsControls.jsx';
import { usePreviewFilmLook } from '../PreviewFilmLook.jsx';
import useFilmLookPresets from '../../../hooks/useFilmLookPresets.js';
import { isFilmLookNeutral } from '../../../lib/filmLook.js';
import { scenePosterSrc } from '../../../lib/musicVideoPreview.js';
import { hasMusicVideoFilmLook } from '../../../../../server/lib/musicVideo/musicVideoFilmLook.js';

/**
 * Full-editor Film Look studio panel for Music Video projects: edits the whole
 * video's film look, overscan/template finish, and the playhead shot's look
 * override while previewing every stock and preset over the live playhead frame.
 */
export default function EditorFilmLookPanel({
  project,
  playheadScene = null,
  playheadFrameSrc = null,
  posters = null,
  shotName = null,
  locked = false,
  onEditLocal,
  onSave,
  onEditShot = null,
}) {
  const saved = useFilmLookPresets();
  const [lookOn, toggleLook] = usePreviewFilmLook();
  const sampleId = useId();
  const overscanId = useId();
  const [pickedId, setPickedId] = useState(null);
  const [hovered, setHovered] = useState(null);
  const [overscanDraft, setOverscanDraft] = useState(null);

  const scenes = project.scenes || [];
  const documentMode = project.composition?.mode === 'document';
  const anyLookOn = hasMusicVideoFilmLook(project);
  const overscan = Number.isFinite(project.overscan) && project.overscan > 0 ? project.overscan : 0;

  const sampleShots = useMemo(
    () => scenes
      .map((scene, index) => ({
        scene,
        number: index + 1,
        src: posters?.get(scene.sceneId) ?? scenePosterSrc(scene, scenes),
      }))
      .filter(({ src }) => Boolean(src)),
    [scenes, posters],
  );

  const playheadShotPoster = playheadScene
    ? (posters?.get(playheadScene.sceneId) ?? scenePosterSrc(playheadScene, scenes))
    : null;
  const playheadLabel = playheadScene
    ? (shotName ? shotName(playheadScene) : `Shot ${scenes.indexOf(playheadScene) + 1}`)
    : null;
  const pickedSample = pickedId ? sampleShots.find(({ scene }) => scene.sceneId === pickedId) || null : null;
  const livePlayheadSrc = playheadFrameSrc || playheadShotPoster || sampleShots[0]?.src || null;
  const previewSrc = pickedSample ? pickedSample.src : livePlayheadSrc;
  const previewAlt = pickedSample
    ? (shotName ? shotName(pickedSample.scene) : `Shot ${pickedSample.number}`)
    : (playheadLabel ? `Playhead · ${playheadLabel}` : 'Playhead frame');

  const commitOverscan = (raw) => {
    setOverscanDraft(null);
    const n = Number(raw);
    const next = Number.isFinite(n) && n > 0 ? Math.min(8, Math.round(n * 100) / 100) : null;
    onEditLocal({ overscan: next });
    onSave({ overscan: next });
  };

  return (
    <section aria-label="Film look" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="inline-flex items-center gap-1.5 text-sm font-medium text-port-text">
            <Aperture size={14} className="text-port-accent" aria-hidden="true" /> Film look
          </h3>
          <span className="text-[11px] text-port-text-muted">{anyLookOn ? 'Active' : 'Clean'}</span>
        </div>
        <button
          type="button"
          onClick={toggleLook}
          aria-pressed={lookOn}
          title={lookOn ? 'Showing film look live on the editor player' : 'Show film look live on the editor player'}
          className={`inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded border px-2 text-xs pointer-fine:sm:min-h-[28px] ${
            lookOn ? 'border-port-accent bg-port-accent/15 text-port-accent' : 'border-port-border bg-port-bg text-port-text-muted hover:text-port-text'
          }`}
        >
          <Film size={12} aria-hidden="true" /> Live on player
        </button>
      </div>

      {previewSrc && (
        <div className="sticky top-0 z-10 space-y-1 bg-port-card pb-1">
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor={sampleId} className="shrink-0 text-port-text-muted">Preview</label>
            <select
              id={sampleId}
              value={pickedSample ? pickedSample.scene.sceneId : ''}
              onChange={(event) => setPickedId(event.target.value || null)}
              className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0"
            >
              <option value="">Playhead{playheadLabel ? ` · ${playheadLabel}` : ''}</option>
              {sampleShots.map(({ scene, number }) => (
                <option key={scene.sceneId} value={scene.sceneId}>
                  {shotName ? shotName(scene) : `Shot ${number}`}{scene.sectionLabel ? ` · ${scene.sectionLabel}` : ''}
                </option>
              ))}
            </select>
          </div>
          <FilmLookPreview
            src={previewSrc}
            alt={previewAlt}
            look={hovered?.look || project.filmLook}
            previewLabel={hovered?.label || null}
            showControls
            className="flex items-center justify-center overflow-hidden rounded bg-black [&_img]:max-h-[26dvh]"
          />
        </div>
      )}

      <fieldset disabled={locked} className="min-w-0 space-y-3">
        {playheadScene && onEditShot && (
          <div className="rounded border border-port-border bg-port-bg/40 p-2">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <p className="min-w-0 truncate text-[11px] font-medium text-port-text">
                Shot override · {playheadLabel}
              </p>
              {playheadScene.filmLook != null && (
                <span className="shrink-0 rounded bg-port-accent/15 px-1.5 py-px text-[10px] text-port-accent">
                  Custom
                </span>
              )}
            </div>
            <ShotFilmLook
              project={project}
              scene={playheadScene}
              scopeLabel="Video"
              sampleSrc={playheadFrameSrc || playheadShotPoster}
              fieldId={(field) => `mv-editor-shot-${playheadScene.sceneId}-${field}`}
              onChange={(patch) => onEditShot(playheadScene.sceneId, patch)}
            />
          </div>
        )}

        <FilmLookControls
          look={project.filmLook}
          compact
          saved={saved}
          previewSrc={previewSrc}
          onPreview={(previewLook, label) => setHovered(previewLook ? { look: previewLook, label } : null)}
          onChange={(look) => onEditLocal({ filmLook: look })}
          onCommit={(look) => onSave({ filmLook: isFilmLookNeutral(look) ? null : look })}
        />

        <details className="rounded border border-port-border bg-port-bg/40 p-2 text-xs">
          <summary className="cursor-pointer font-medium text-port-text">Overscan &amp; finishing</summary>
          <div className="mt-2 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={overscanId} className="text-port-text-muted">Overscan</label>
              <input
                id={overscanId}
                type="number"
                min={0}
                max={8}
                step={0.5}
                value={overscanDraft ?? String(overscan)}
                onChange={(event) => setOverscanDraft(event.target.value)}
                onBlur={(event) => commitOverscan(event.target.value)}
                className="w-20 min-h-[44px] rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0"
              />
              <span className="text-port-text-muted">% edge crop</span>
            </div>
            {documentMode && (
              <TemplateEffectsControls
                project={project}
                onChange={onEditLocal}
                onCommit={(patch) => { onEditLocal(patch); onSave(patch); }}
              />
            )}
          </div>
        </details>
      </fieldset>
    </section>
  );
}

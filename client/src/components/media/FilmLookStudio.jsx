/**
 * Shared Film Look studio body: sample-shot selector, sticky live preview with
 * hover override, optional caller controls, the photochemical preset grid, (when the
 * caller lists takes in `compareMedia`) the read-only Compare look panel and (when the
 * caller passes `develop`) the Develop look reference plan (#25119).
 */
import { useId, useState } from 'react';
import DevelopLook from './DevelopLook.jsx';
import FilmLookControls from './FilmLookControls.jsx';
import FilmLookPreview from './FilmLookPreview.jsx';
import LookComparePanel from './LookComparePanel.jsx';
import { useStickyTopOffset } from '../../hooks/useStickyTopOffset';

export default function FilmLookStudio({
  samples = [],
  playheadSrc = null,
  playheadLabel = null,
  look,
  onChange,
  onCommit = null,
  presets = null,
  selectLabel = 'Sample',
  previewClassName = 'flex items-center justify-center overflow-hidden rounded bg-black [&_img]:max-h-[28dvh]',
  compareMedia = null,
  onSeekCompare = null,
  children = null,
  develop = null,
}) {
  const selectId = useId();
  const [pickedId, setPickedId] = useState(null);
  const [hovered, setHovered] = useState(null);

  const pickedSample = pickedId ? samples.find((s) => s.id === pickedId) || null : null;
  const previewSrc = pickedSample ? pickedSample.src : (playheadSrc || samples[0]?.src || null);
  const stickyPreviewRef = useStickyTopOffset(Boolean(previewSrc));
  const previewAlt = pickedSample
    ? pickedSample.label
    : (playheadLabel ? `Playhead · ${playheadLabel}` : 'Playhead frame');

  return (
    <>
      {previewSrc && (
        <div ref={stickyPreviewRef} className="sticky top-0 z-10 space-y-1 bg-port-card pb-1">
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor={selectId} className="shrink-0 text-port-text-muted">{selectLabel}</label>
            <select
              id={selectId}
              value={pickedSample ? pickedSample.id : ''}
              onChange={(event) => setPickedId(event.target.value || null)}
              className="min-h-[44px] min-w-0 flex-1 rounded border border-port-border bg-port-bg px-2 py-1 pointer-fine:sm:min-h-0"
            >
              <option value="">Playhead{playheadLabel ? ` · ${playheadLabel}` : ''}</option>
              {samples.map((sample) => (
                <option key={sample.id} value={sample.id}>
                  {sample.label}
                </option>
              ))}
            </select>
          </div>
          <FilmLookPreview
            src={previewSrc}
            alt={previewAlt}
            look={hovered?.look || look}
            previewLabel={hovered?.label || null}
            showControls
            className={previewClassName}
          />
        </div>
      )}

      {children}

      {compareMedia && <LookComparePanel media={compareMedia} onSeek={onSeekCompare} />}

      {develop && (
        <details className="rounded border border-port-border bg-port-bg/40 p-2">
          <summary className="cursor-pointer text-xs font-medium text-port-text">Develop look from a reference</summary>
          <div className="mt-2">
            <DevelopLook samples={samples} filmLook={look} {...develop} />
          </div>
        </details>
      )}

      <FilmLookControls
        look={look}
        compact
        saved={presets}
        previewSrc={previewSrc}
        onPreview={(previewLook, label) => setHovered(previewLook ? { look: previewLook, label } : null)}
        onChange={onChange}
        onCommit={onCommit || onChange}
      />
    </>
  );
}

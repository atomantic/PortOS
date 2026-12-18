import { useState } from 'react';
import { Minus, Plus } from '../icons';

const STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];
const btn = 'border border-port-border rounded px-2 min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 text-xs hover:bg-port-bg/60 disabled:opacity-40';

/**
 * A map or diagram with Fit / 100% / zoom steps. Fit shows the whole image in
 * the pane; a zoom step renders it at that multiple of its natural size inside
 * a scrolling frame, so detail on a large seating plan stays reachable. The
 * image is always an `<img>`: an SVG shown here can never run script.
 */
export default function DevArtifactImageZoom({ src, alt, onLoad, onError }) {
  const [zoom, setZoom] = useState('fit');
  const [natural, setNatural] = useState(null);
  const index = zoom === 'fit' ? -1 : STEPS.indexOf(zoom);
  const step = (dir) => {
    if (zoom === 'fit') return setZoom(dir > 0 ? 1 : 0.5);
    setZoom(STEPS[Math.max(0, Math.min(STEPS.length - 1, index + dir))]);
  };
  return (
    <div className="space-y-1.5 min-w-0">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Image zoom">
        <button type="button" className={btn} aria-pressed={zoom === 'fit'} onClick={() => setZoom('fit')}>Fit</button>
        <button type="button" className={btn} aria-pressed={zoom === 1} onClick={() => setZoom(1)}>100%</button>
        <button type="button" className={`${btn} pointer-coarse:min-h-11 pointer-coarse:min-w-11`} onClick={() => step(-1)} disabled={zoom === STEPS[0]} aria-label="Zoom out"><Minus size={12} aria-hidden="true" /></button>
        <button type="button" className={`${btn} pointer-coarse:min-h-11 pointer-coarse:min-w-11`} onClick={() => step(1)} disabled={zoom === STEPS[STEPS.length - 1]} aria-label="Zoom in"><Plus size={12} aria-hidden="true" /></button>
        <span className="text-xs text-port-text-muted" role="status">{zoom === 'fit' ? 'Fit to pane' : `${Math.round(zoom * 100)}%`}</span>
      </div>
      <div className="overflow-auto rounded border border-port-border bg-port-bg max-h-[calc(100vh-14rem)] min-h-[12rem]">
        <img
          src={src}
          alt={alt}
          onLoad={(e) => { setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight }); onLoad?.(); }}
          onError={onError}
          className={zoom === 'fit' ? 'block max-w-full max-h-[calc(100vh-14rem)] mx-auto object-contain' : 'block max-w-none'}
          style={zoom !== 'fit' && natural?.w ? { width: natural.w * zoom, height: natural.h * zoom } : undefined}
        />
      </div>
    </div>
  );
}

import { useState, useEffect } from 'react';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { Info, X } from '../icons';
import GraphScene, { graphMotionSettings } from './GraphScene';
import useGraphCanvasInteraction from './useGraphCanvasInteraction';
import TouchDragHint from './TouchDragHint';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';

/**
 * Shared 3D graph canvas shell used by `BrainGraph` and `MemoryGraph`.
 *
 * Owns the viewport-clamped canvas container, reduced-motion settings,
 * pointer/touch-pick/tooltip wiring (`useGraphCanvasInteraction`),
 * `ThreeCanvas` + `GraphScene`, `TouchDragHint`, optional `emptyState` and
 * `loadingOverlay` slots, opt-in `Clear selection` button + `Escape` clearing,
 * collapsible `roomy-viewport` legend, and clamped `pointer-coarse:hidden`
 * hover tooltip.
 */
export default function GraphCanvasShell({
  graph,
  selectedId,
  adjacentIds,
  nodeColor,
  edgeColor,
  edgeIntensity,
  onSelect,
  onFocus,
  onClearSelection,
  ariaLabel,
  emptyState,
  loadingOverlay,
  legend,
  renderTooltip
}) {
  // Mobile-only: the legend auto-shows on a roomy viewport (CSS, not this flag).
  const [legendOpen, setLegendOpen] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const motionSettings = graphMotionSettings(reducedMotion);

  const {
    pickRef,
    touchGestureRef,
    hoveredNode,
    tooltipStyle,
    handleHover,
    handlePointerMove,
    touchHintVisible,
    handlePointerDown,
    handlePointerUp,
    handlePointerMissed
  } = useGraphCanvasInteraction({ onSelect });

  // Escape always clears selection when the caller opts in. Clicking "empty
  // space" is unreliable for un-isolating: unselected nodes are only dimmed
  // (not removed), so they still capture clicks, and onPointerMissed ignores
  // any orbit drag.
  useEffect(() => {
    if (!selectedId || !onClearSelection) return;
    const onKey = (e) => {
      if (e.key === 'Escape') onClearSelection();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedId, onClearSelection]);

  return (
    /* Viewport-relative rather than a flat 500px: the canvas is a
       touch-action:none dead zone for page scrolling, so on a phone (and
       especially in landscape, where 500px overflowed the whole viewport) it
       has to leave room to scroll past. Caps at the original 500px on
       desktop, floors at 240px so it stays usable on a short viewport. */
    <div
      className="relative bg-port-card border border-port-border rounded-lg overflow-hidden h-[clamp(240px,45vh,500px)]"
      onPointerDown={handlePointerDown}
      onPointerUp={handlePointerUp}
      onPointerMove={handlePointerMove}
    >
      {graph && (
        <ThreeCanvas
          camera={{ position: [0, 0, 80], fov: 50 }}
          frameloop={motionSettings.frameloop}
          dpr={[1, 1.5]}
          style={{ background: 'rgb(var(--port-bg))' }}
          gl={{ antialias: true }}
          onPointerMissed={handlePointerMissed}
          ariaLabel={ariaLabel}
        >
          <GraphScene
            graph={graph}
            selectedId={selectedId}
            adjacentIds={adjacentIds}
            nodeColor={nodeColor}
            edgeColor={edgeColor}
            edgeIntensity={edgeIntensity}
            onSelect={onSelect}
            onFocus={onFocus}
            onHover={handleHover}
            pickRef={pickRef}
            touchGestureRef={touchGestureRef}
            reducedMotion={reducedMotion}
          />
        </ThreeCanvas>
      )}

      <TouchDragHint visible={touchHintVisible} />

      {!graph && emptyState}

      {loadingOverlay}

      {/* Always-reachable un-isolate control (opt-in via onClearSelection so
          tabs with fixed keyboard tab orders don't gain an unexpected stop). */}
      {selectedId && onClearSelection && (
        <button
          type="button"
          onClick={onClearSelection}
          title="Clear selection (Esc)"
          className="absolute top-3 right-3 z-10 flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] pointer-fine:sm:min-h-[32px] text-xs bg-port-bg/90 border border-port-border text-gray-300 hover:text-white rounded-lg transition-colors"
        >
          <X size={14} />
          Clear selection
        </button>
      )}

      {/* Legend. Its ~200px blankets a short canvas, so it auto-shows only on
          a `roomy-viewport` (wide AND tall — see index.css); otherwise it
          collapses behind a toggle and expands upward from the corner.
          pointer-events-none on the WRAPPER, not just the panel: it covers a
          corner of the canvas, and as a hit-testable box it would swallow the
          orbit drags the panel alone used to let through (pointer-events is
          inherited, so the panel needs no declaration of its own; the toggle
          opts back in). */}
      {legend && (
        <div className="absolute bottom-3 left-3 z-10 flex flex-col items-start gap-1.5 pointer-events-none">
          <div
            data-testid="graph-legend"
            className={`${legendOpen ? 'block' : 'hidden'} roomy-viewport:block bg-port-bg/90 border border-port-border rounded-lg p-3 text-xs space-y-1.5`}
          >
            {legend}
          </div>
          <button
            type="button"
            onClick={() => setLegendOpen(o => !o)}
            aria-expanded={legendOpen}
            className="roomy-viewport:hidden pointer-events-auto flex items-center gap-1.5 px-2.5 py-1.5 min-h-[44px] pointer-fine:sm:min-h-[32px] text-[11px] bg-port-bg/90 border border-port-border text-gray-400 hover:text-white rounded-lg transition-colors"
          >
            <Info size={12} />
            Legend
          </button>
        </div>
      )}

      {/* Hover tooltip. Suppressed on a coarse pointer: there is no hover to
          preview with — a tap selects the node and the detail panel below
          already shows the same record — and it would otherwise flash under
          the user's own finger. Position is clamped
          (useGraphCanvasInteraction's `tooltipStyle`) so it can't run off the
          right edge of a narrow window. */}
      {hoveredNode && renderTooltip && (
        <div
          className="fixed z-50 pointer-events-none pointer-coarse:hidden bg-port-bg border border-port-border rounded-lg px-3 py-2 shadow-lg"
          style={tooltipStyle}
        >
          {renderTooltip(hoveredNode)}
        </div>
      )}
    </div>
  );
}

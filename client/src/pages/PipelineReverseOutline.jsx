/**
 * Pipeline — Reverse Outline (#1286).
 *
 * A color-coded scene map of the drafted manuscript: rows = plotlines, columns
 * = scenes in reading order. Each filled cell is a scene on that plotline
 * (primary = solid, secondary = ring); clicking jumps into the manuscript
 * editor at that scene's issue. Surfaces thread cadence, gaps, and tangles at a
 * glance. Generation streams progress over SSE.
 */

import { BookOpen, Compass } from '../components/icons';
import {
  getReverseOutline,
  generateReverseOutline,
  cancelReverseOutline,
  getReverseOutlineStatus,
  pipelineReverseOutlineSseUrl,
} from '../services/apiPipeline.js';
import SeriesRunPageShell from '../components/pipeline/SeriesRunPageShell';
import useUrlParams from '../hooks/useUrlParams';
import { buildPlotlineGrid, sceneComponentCount } from '../lib/reverseOutlineGrid.js';
import { pluralize } from '../lib/textUtils';

const hasOutlineContent = (outline) => outline?.status === 'complete' && (outline?.scenes?.length || 0) > 0;

const SKELETON = { label: 'Loading reverse outline', cards: 3 };

const GENERATE_BUTTON = {
  buildLabel: 'Generate outline',
  rebuildLabel: 'Regenerate',
  busyLabel: 'Generating…',
  buildTitle: 'Segment the manuscript into a reverse outline',
  rebuildTitle: 'Re-segment the current manuscript',
};

const TOASTS = {
  complete: (frame) => `Reverse outline ready — ${pluralize(frame.sceneCount || 0, 'scene')}`,
  noContent: 'Nothing drafted yet — write or import a manuscript first',
  canceled: 'Reverse outline canceled',
  failed: 'Reverse outline failed',
  reconciled: 'Reverse outline run finished — showing the saved outline',
  loadError: 'Failed to load reverse outline',
  startError: 'Failed to start reverse outline',
};

const EMPTY_STATES = {
  busy: 'Segmenting the manuscript into scenes…',
  noContent: 'Nothing is drafted yet. Write or import a manuscript, then generate the reverse outline.',
  initial: 'No reverse outline yet. Generate one to map your scenes by plotline.',
};

export default function PipelineReverseOutline() {
  // Scene selection lives in the URL (`?scene=<sceneId>`) so the open detail
  // panel is shareable, bookmarkable, and survives a reload.
  const [searchParams, updateParams] = useUrlParams();

  return (
    <SeriesRunPageShell
      fetchData={getReverseOutline}
      generate={generateReverseOutline}
      cancel={cancelReverseOutline}
      fetchStatus={getReverseOutlineStatus}
      sseUrl={pipelineReverseOutlineSseUrl}
      // The regenerated outline mints new scene ids — drop the stale selection.
      onBeforeGenerate={() => updateParams({ scene: null }, { replace: true })}
      hasContent={hasOutlineContent}
      forceOnGenerate={hasOutlineContent}
      icon={Compass}
      title="Reverse Outline"
      noun="reverse outline"
      skeleton={SKELETON}
      generateButton={GENERATE_BUTTON}
      toasts={TOASTS}
      staleMessage="The manuscript changed since this outline was generated — regenerate to refresh."
      emptyStates={EMPTY_STATES}
    >
      {({ data: outline, seriesId, navigate }) => {
        const scenes = outline?.scenes || [];
        const plotlines = outline?.plotlines || [];
        const { rows } = buildPlotlineGrid(scenes, plotlines);
        // A stale/deleted `?scene=` id resolves to null — the detail panel falls back
        // to its "click a marker" placeholder instead of rendering a blank card.
        const selected = scenes.find((s) => s.id === searchParams.get('scene')) || null;
        const handleSelect = (scene) => updateParams({ scene: scene.id });

        return (
          <div className="flex flex-col gap-4">
            <PlotlineLegend rows={rows} />
            <PlotlineGrid rows={rows} scenes={scenes} selected={selected} onSelect={handleSelect} />
            <SceneDetail scene={selected} plotlines={plotlines} seriesId={seriesId} navigate={navigate} />
            <p className="text-xs text-gray-500">
              {scenes.length} scenes · {plotlines.length} plotlines
              {outline?.truncated ? ' · manuscript truncated for analysis (long series)' : ''}
            </p>
          </div>
        );
      }}
    </SeriesRunPageShell>
  );
}

function PlotlineLegend({ rows }) {
  return (
    <div className="flex flex-wrap gap-3">
      {rows.map(({ plotline, count }) => (
        <span key={plotline.id} className="inline-flex items-center gap-1.5 text-xs text-gray-300">
          <span className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: plotline.color }} />
          <span className="font-medium">{plotline.label}</span>
          <span className="text-gray-500">· {plotline.kind} · {count}</span>
        </span>
      ))}
    </div>
  );
}

function PlotlineGrid({ rows, scenes, selected, onSelect }) {
  return (
    <div className="overflow-x-auto border border-port-border rounded-lg">
      <table className="border-collapse">
        <caption className="sr-only">Plotline scene grid</caption>
        <thead>
          <tr>
            <th scope="col" className="sticky left-0 z-10 bg-port-card text-left text-xs text-gray-500 font-normal px-3 py-2 min-w-[10rem]">
              Plotline
            </th>
            {scenes.map((scene) => (
              <th key={scene.id} scope="col" className="min-w-6 px-0.5 py-2 text-[10px] text-gray-600 font-normal align-bottom">
                {scene.issueNumber != null ? scene.issueNumber : <span className="sr-only">{scene.heading || 'Scene'}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ plotline, cells }) => (
            <tr key={plotline.id} className="border-t border-port-border/50">
              <th scope="row" className="sticky left-0 z-10 bg-port-card px-3 py-1.5 min-w-[10rem] text-left font-normal">
                <span className="inline-flex items-center gap-1.5 text-xs text-gray-300">
                  <span aria-hidden="true" className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ backgroundColor: plotline.color }} />
                  <span className="truncate max-w-[8rem]" title={plotline.label}>{plotline.label}</span>
                </span>
              </th>
              {cells.map((cell, i) => {
                const sceneTitle = `${scenes[i].heading || 'Scene'}${cell?.role === 'secondary' ? ' (secondary)' : ''}`;
                const isSelected = Boolean(cell && selected?.id === cell.scene.id);
                return (
                  <td key={scenes[i].id} className="min-w-6 px-0.5 py-1.5 text-center">
                    {cell ? (
                      <button
                        type="button"
                        onClick={() => onSelect(cell.scene)}
                        aria-label={`${plotline.label}: ${sceneTitle}`}
                        aria-pressed={isSelected}
                        title={sceneTitle}
                        className="inline-flex items-center justify-center min-w-6 min-h-6 pointer-coarse:min-h-11 pointer-coarse:min-w-11 rounded-full align-middle group"
                      >
                        <span
                          aria-hidden="true"
                          className={`w-3.5 h-3.5 rounded-full transition-transform group-hover:scale-125 ${isSelected ? 'ring-2 ring-white' : ''}`}
                          style={cell.role === 'primary'
                            ? { backgroundColor: plotline.color }
                            : { boxShadow: `inset 0 0 0 2px ${plotline.color}` }}
                        />
                      </button>
                    ) : (
                      <span aria-hidden="true" className="w-3.5 h-3.5 inline-block align-middle" />
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SceneDetail({ scene, plotlines, seriesId, navigate }) {
  if (!scene) {
    return <p className="text-xs text-gray-500">Click a scene marker to see its detail.</p>;
  }
  const plotline = plotlines.find((p) => p.id === scene.plotlineId);
  const componentLabels = ['narrative', 'action', 'dialogue'].filter((k) => scene.components?.[k]);
  return (
    <div className="border border-port-border rounded-lg p-4 bg-port-card flex flex-col gap-2">
      <div className="flex items-center gap-2">
        {plotline ? <span className="w-3 h-3 rounded-sm shrink-0" style={{ backgroundColor: plotline.color }} /> : null}
        <h2 className="text-sm font-semibold text-white">{scene.heading || 'Scene'}</h2>
        <span className="text-xs text-gray-500">
          {plotline?.label || 'Unassigned'}
          {scene.issueNumber != null ? ` · Issue ${scene.issueNumber}` : ''}
        </span>
        {scene.issueNumber != null ? (
          <button
            type="button"
            onClick={() => navigate(`/pipeline/series/${seriesId}/manuscript/${scene.issueNumber}`)}
            className="ml-auto inline-flex items-center gap-1 px-2 py-1 rounded text-xs text-gray-400 hover:text-white border border-port-border"
            title="Open this scene's issue in the manuscript editor"
          >
            <BookOpen size={12} /> Open in editor
          </button>
        ) : null}
      </div>
      {scene.summary ? <p className="text-sm text-gray-300">{scene.summary}</p> : null}
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-500">
        {scene.povCharacter ? <span>POV: <span className="text-gray-300">{scene.povCharacter}</span></span> : null}
        {scene.setting ? <span>Setting: <span className="text-gray-300">{scene.setting}</span></span> : null}
        <span>
          Components: <span className={sceneComponentCount(scene) >= 2 ? 'text-port-success' : 'text-port-warning'}>
            {componentLabels.length ? componentLabels.join(' · ') : 'none detected'}
          </span>
        </span>
        {scene.charactersPresent?.length ? (
          <span>Present: <span className="text-gray-300">{scene.charactersPresent.join(', ')}</span></span>
        ) : null}
      </div>
      {scene.anchorQuote ? <p className="text-xs italic text-gray-500">“{scene.anchorQuote}”</p> : null}
    </div>
  );
}

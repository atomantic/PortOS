import { memo, useMemo } from 'react';
import { STORY_SHAPES } from '../pipeline/StoryShapes';
import { makePatcher } from './importerHelpers';

const SeasonCard = memo(function SeasonCard({ idx, season, onPatch }) {
  return (
    <div className="border border-port-border rounded p-3">
      <div className="grid grid-cols-1 sm:grid-cols-[80px_1fr] gap-3">
        <div>
          <label htmlFor={`season-${idx}-number`} className="block text-xs font-medium mb-1">#</label>
          <input
            id={`season-${idx}-number`}
            type="number"
            min="1"
            max="99"
            value={season.number ?? ''}
            onChange={(e) => onPatch(idx, {
              number: e.target.value === '' ? undefined : Number(e.target.value),
            })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
          />
        </div>
        <div>
          <label htmlFor={`season-${idx}-title`} className="block text-xs font-medium mb-1">Title</label>
          <input
            id={`season-${idx}-title`}
            type="text"
            value={season.title || ''}
            onChange={(e) => onPatch(idx, { title: e.target.value })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
          />
        </div>
      </div>
      <label htmlFor={`season-${idx}-synopsis`} className="block text-xs font-medium mb-1 mt-2">Synopsis</label>
      <textarea
        id={`season-${idx}-synopsis`}
        value={season.synopsis || ''}
        onChange={(e) => onPatch(idx, { synopsis: e.target.value })}
        className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm min-h-[60px]"
      />
    </div>
  );
});

export default function ArcReviewSection({ arc, setArc, seasons, setSeasons, arcShapeIds }) {
  const patchSeasonAt = useMemo(() => makePatcher(setSeasons), [setSeasons]);
  if (!arc && seasons.length === 0) {
    return (
      <section className="bg-port-card border border-port-border rounded-lg p-4">
        <h2 className="text-lg font-semibold mb-2">Arc</h2>
        <p className="text-xs text-port-text-muted">LLM did not produce an arc — series will be created without arc metadata.</p>
      </section>
    );
  }
  const a = arc || {};
  // Filter so the dropdown can never offer a shape the commit-side
  // `z.enum(ARC_SHAPE_IDS)` would reject. `null` sentinel = config not yet
  // loaded; show all client shapes meanwhile.
  const allowedShapes = Array.isArray(arcShapeIds) && arcShapeIds.length > 0
    ? STORY_SHAPES.filter((s) => arcShapeIds.includes(s.id))
    : STORY_SHAPES;
  return (
    <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
      <h2 className="text-lg font-semibold">Arc</h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label htmlFor="arc-logline" className="block text-sm font-medium mb-1">Logline</label>
          <input
            id="arc-logline"
            type="text"
            value={a.logline || ''}
            onChange={(e) => setArc({ ...a, logline: e.target.value })}
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm focus:outline-hidden focus:border-port-accent"
          />
        </div>
        <div>
          <label htmlFor="arc-shape" className="block text-sm font-medium mb-1">Shape (Vonnegut)</label>
          <select
            id="arc-shape"
            value={a.shape || ''}
            onChange={(e) => setArc({ ...a, shape: e.target.value || undefined })}
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm focus:outline-hidden focus:border-port-accent"
          >
            <option value="">— pick one —</option>
            {allowedShapes.map((s) => (
              <option key={s.id} value={s.id}>{s.label}</option>
            ))}
          </select>
        </div>
      </div>
      <div>
        <label htmlFor="arc-summary" className="block text-sm font-medium mb-1">Summary</label>
        <textarea
          id="arc-summary"
          value={a.summary || ''}
          onChange={(e) => setArc({ ...a, summary: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm focus:outline-hidden focus:border-port-accent min-h-[120px]"
        />
      </div>
      <div>
        <label htmlFor="arc-protagonist" className="block text-sm font-medium mb-1">Protagonist Arc</label>
        <textarea
          id="arc-protagonist"
          value={a.protagonistArc || ''}
          onChange={(e) => setArc({ ...a, protagonistArc: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm focus:outline-hidden focus:border-port-accent min-h-[80px]"
        />
      </div>
      {seasons.length > 0 && (
        <div>
          <h3 className="text-sm font-medium mb-2">Seasons ({seasons.length})</h3>
          <div className="space-y-2">
            {seasons.map((s, idx) => (
              <SeasonCard key={`season-${idx}`} idx={idx} season={s} onPatch={patchSeasonAt} />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

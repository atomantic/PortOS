import { useState } from 'react';
import { useNavigate } from '../lib/router/index.js';
import { Rocket, Lightbulb, FileInput, NotebookPen, Waypoints } from '../components/icons';
import PageHeader from '../components/PageHeader';
import { listUniverseNames } from '../services/apiUniverseBuilder.js';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';

const fetchUniverses = () => listUniverseNames({ silent: true });

// The "Start a Story" onramp (issue #1633, Phase 1). One clear front door that
// answers "how do you want to begin?" and routes into the existing engines
// unchanged — Story Builder (idea), Importer (existing work), Writers Room
// (prose), and FableLoom (branching interactive). It also asks the universe
// question up front: start fresh, or attach the new story to an existing
// universe. The chosen universe is forwarded to all four engines via
// `?universeId=…`.
const MODES = [
  {
    id: 'idea',
    title: 'From an idea',
    icon: Lightbulb,
    desc: 'Start with a seed idea and let the guided Story Builder shape it into a universe, linear series, and issues.',
    to: '/story-builder',
    consumesUniverse: true,
  },
  {
    id: 'import',
    title: 'From an existing work',
    icon: FileInput,
    desc: 'Bring in a finished prose or script. The Importer reverse-engineers canon, arc, and an issue split seeded with your text.',
    to: '/importer',
    consumesUniverse: true,
  },
  {
    id: 'prose',
    title: 'From writing prose',
    icon: NotebookPen,
    desc: 'Open the Writers Room and draft freely, then promote into the production pipeline when you’re ready.',
    to: '/writers-room',
    consumesUniverse: true,
  },
  {
    id: 'interactive',
    title: 'Branching interactive story',
    icon: Waypoints,
    desc: 'Open FableLoom to build a branching scene-graph narrative with multiple endings that readers play through, rather than a linear series.',
    to: '/fableloom',
    consumesUniverse: true,
  },
];

export default function StartStory() {
  const navigate = useNavigate();
  const { items: universes, error, retry } = useListResource(fetchUniverses);
  const [useExisting, setUseExisting] = useState(false);
  const [universeId, setUniverseId] = useState('');

  // Only named universes can be an attach target: the Importer matches universes
  // by name (not id), so forwarding an untitled one would silently start fresh;
  // and an "(untitled universe)" option is indistinguishable from any other in
  // the dropdown anyway. Name the universe first, then attach.
  const namedUniverses = universes.filter((u) => (u.name || '').trim());

  // A universe must actually be picked before the mode cards can attach it.
  const needsUniversePick = useExisting && !universeId;
  // The universe id to forward, or '' when starting fresh / not yet picked.
  const attachUniverseId = useExisting ? universeId : '';

  const go = (mode) => {
    if (needsUniversePick) return;
    const attach = attachUniverseId && mode.consumesUniverse;
    const query = attach ? `?universeId=${encodeURIComponent(attachUniverseId)}` : '';
    navigate(`${mode.to}${query}`);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={Rocket}
        title="Start a Story"
        subtitle="How do you want to begin? Pick the door that fits your format — guided linear series, imported prose, freeform drafting, or a branching interactive FableLoom story."
      />
      <div className="flex-1 min-h-0 overflow-auto p-4">
        <div className="max-w-4xl mx-auto space-y-6">
          {/* Universe choice, asked up front for all four modes. */}
          <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
            <fieldset className="border-0 p-0 m-0 min-w-0 space-y-3">
              <legend className="p-0">
                <h2 className="text-sm font-semibold text-port-text">Which universe?</h2>
              </legend>
              {error && <ListLoadError what="universes" error={error} onRetry={retry} />}
              <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                <label className="flex items-center gap-2 text-sm text-port-text cursor-pointer">
                  <input
                    type="radio"
                    name="universe-choice"
                    checked={!useExisting}
                    onChange={() => { setUseExisting(false); setUniverseId(''); }}
                    className="accent-port-accent"
                  />
                  Start fresh
                </label>
                <label className="flex items-center gap-2 text-sm text-port-text cursor-pointer">
                  <input
                    type="radio"
                    name="universe-choice"
                    checked={useExisting}
                    onChange={() => setUseExisting(true)}
                    className="accent-port-accent"
                    disabled={namedUniverses.length === 0}
                  />
                  Use an existing universe
                </label>
                {useExisting && (
                  <select
                    id="start-story-universe"
                    aria-label="Existing universe"
                    value={universeId}
                    onChange={(e) => setUniverseId(e.target.value)}
                    className="bg-port-bg border border-port-border rounded px-3 py-1.5 text-sm text-port-text sm:ml-auto"
                  >
                    <option value="">Select a universe…</option>
                    {namedUniverses.map((u) => (
                      <option key={u.id} value={u.id}>{u.name}</option>
                    ))}
                  </select>
                )}
              </div>
            </fieldset>
            {needsUniversePick && (
              <p role="status" className="text-xs text-port-warning">Pick a universe above to continue, or switch to “Start fresh.”</p>
            )}
          </section>

          {/* The four intake modes. */}
          <section className="grid gap-4 sm:grid-cols-2">
            {MODES.map((mode) => {
              const Icon = mode.icon;
              const attaches = attachUniverseId && mode.consumesUniverse;
              return (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => go(mode)}
                  disabled={needsUniversePick}
                  className={`text-left bg-port-card border border-port-border rounded-lg p-4 space-y-2 transition-colors ${
                    needsUniversePick
                      ? 'opacity-50 cursor-not-allowed'
                      : 'hover:border-port-accent'
                  }`}
                >
                  <Icon className="w-6 h-6 text-port-accent" />
                  <h3 className="font-semibold text-port-text">{mode.title}</h3>
                  <p className="text-sm text-port-text-muted">{mode.desc}</p>
                  {attaches && (
                    <p className="text-xs text-port-success">Will attach to the selected universe.</p>
                  )}
                </button>
              );
            })}
          </section>
        </div>
      </div>
    </div>
  );
}

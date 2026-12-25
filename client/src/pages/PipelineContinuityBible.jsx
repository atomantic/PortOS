/**
 * Pipeline — Continuity Bible / Series Continuity view (#1305, PR 1).
 *
 * A browsable established-facts ledger: the concrete, checkable facts the story
 * has committed to, grouped by category (physical traits, ages, dates, places,
 * possessions, world rules, who-knows-what-when). Facts are auto-seeded from
 * universe canon (locked canon = ground truth) and learned from the drafted
 * prose. Each prose fact deep-links to the issue where it was established.
 * Generation streams progress over SSE; the ledger flags itself stale when the
 * manuscript or canon changes.
 */

import { BookOpen, BookMarked, Lock } from '../components/icons';
import {
  getContinuityBible,
  generateContinuityBible,
  cancelContinuityBible,
  getContinuityBibleStatus,
  pipelineContinuityBibleSseUrl,
} from '../services/apiPipeline.js';
import SeriesRunPageShell from '../components/pipeline/SeriesRunPageShell';

// The server ships `ledger.categories` (its FACT_CATEGORIES) with every
// response, so section order + labels come from the server and can't drift.
// This is only a fallback for a payload that predates that field.
const FALLBACK_CATEGORIES = [
  { id: 'physical', label: 'Physical traits' },
  { id: 'age', label: 'Ages & birthdays' },
  { id: 'timeline', label: 'Dates & elapsed time' },
  { id: 'location', label: 'Locations & geography' },
  { id: 'possession', label: 'Possessions & wardrobe' },
  { id: 'world-rule', label: 'World rules' },
  { id: 'knowledge', label: 'Who knows what, when' },
];

const hasLedgerContent = (ledger) => ledger?.status === 'complete' && (ledger?.facts?.length || 0) > 0;
// Force a rebuild whenever a run already completed — even one that extracted 0
// facts — otherwise the server returns the cached empty ledger on every retry
// until the manuscript or canon changes.
const forceLedgerRebuild = (ledger) => ledger?.status === 'complete';

const SKELETON = { label: 'Loading series continuity', cards: 4 };

const GENERATE_BUTTON = {
  buildLabel: 'Build ledger',
  rebuildLabel: 'Rebuild ledger',
  busyLabel: 'Building…',
  buildTitle: 'Build the facts ledger from canon + the drafted manuscript',
  rebuildTitle: 'Re-extract the facts ledger from canon + the current manuscript',
};

const TOASTS = {
  complete: (frame) => `Continuity bible ready — ${frame.factCount || 0} facts`,
  noContent: 'Nothing to build a ledger from — add canon or draft a manuscript first',
  canceled: 'Continuity bible canceled',
  failed: 'Continuity bible failed',
  reconciled: 'Continuity bible run finished — showing the saved ledger',
  loadError: 'Failed to load continuity bible',
  startError: 'Failed to start continuity bible',
};

const EMPTY_STATES = {
  busy: 'Extracting established facts from canon and the manuscript…',
  noContent: 'No canon and nothing drafted yet. Add characters/places/objects or write a manuscript, then build the ledger.',
  initial: 'No continuity bible yet. Build one to ledger the facts your story has established.',
};

export default function PipelineContinuityBible() {
  return (
    <SeriesRunPageShell
      fetchData={getContinuityBible}
      generate={generateContinuityBible}
      cancel={cancelContinuityBible}
      fetchStatus={getContinuityBibleStatus}
      sseUrl={pipelineContinuityBibleSseUrl}
      hasContent={hasLedgerContent}
      forceOnGenerate={forceLedgerRebuild}
      icon={BookMarked}
      title="Series Continuity"
      noun="continuity bible"
      skeleton={SKELETON}
      generateButton={GENERATE_BUTTON}
      toasts={TOASTS}
      staleMessage="The manuscript or canon changed since this ledger was built — rebuild to refresh."
      emptyStates={EMPTY_STATES}
    >
      {({ data: ledger, seriesId, navigate }) => {
        const facts = ledger?.facts || [];
        const categories = ledger?.categories?.length ? ledger.categories : FALLBACK_CATEGORIES;
        const groups = categories
          .map((cat) => ({ ...cat, facts: facts.filter((f) => f.category === cat.id) }))
          .filter((g) => g.facts.length > 0);
        const canonCount = facts.filter((f) => f.source === 'canon').length;

        return (
          <div className="flex flex-col gap-5">
            {groups.map((group) => (
              <FactGroup key={group.id} group={group} seriesId={seriesId} navigate={navigate} />
            ))}
            <p className="text-xs text-gray-500">
              {facts.length} facts · {canonCount} from canon · {facts.length - canonCount} from prose
              {ledger?.truncated ? ' · manuscript truncated for analysis (long series)' : ''}
            </p>
          </div>
        );
      }}
    </SeriesRunPageShell>
  );
}

function FactGroup({ group, seriesId, navigate }) {
  return (
    <section className="border border-port-border rounded-lg overflow-hidden">
      <h2 className="px-3 py-2 bg-port-card text-sm font-semibold text-white flex items-center gap-2">
        {group.label}
        <span className="text-xs text-gray-500 font-normal">{group.facts.length}</span>
      </h2>
      <ul className="divide-y divide-port-border/50">
        {group.facts.map((fact) => (
          <FactRow key={fact.id} fact={fact} seriesId={seriesId} navigate={navigate} />
        ))}
      </ul>
    </section>
  );
}

function FactRow({ fact, seriesId, navigate }) {
  const fromCanon = fact.source === 'canon';
  return (
    <li className="px-3 py-2 flex flex-col gap-1">
      <div className="flex items-start gap-2">
        <span className="text-xs font-medium text-gray-200 shrink-0 mt-0.5">{fact.subject}</span>
        <span className="text-sm text-gray-300 flex-1">{fact.statement}</span>
        <span
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] shrink-0 ${
            fromCanon ? 'bg-port-accent/15 text-port-accent' : 'bg-port-border/40 text-gray-400'
          }`}
          title={fromCanon ? (fact.canonical ? 'Seeded from locked canon (ground truth)' : 'Seeded from universe canon') : 'Learned from the drafted prose'}
        >
          {fromCanon && fact.canonical ? <Lock size={9} /> : null}
          {fromCanon ? 'canon' : 'prose'}
        </span>
      </div>
      {(fact.anchorQuote || fact.issueNumber != null) ? (
        <div className="flex items-center gap-2 text-xs text-gray-500">
          {fact.anchorQuote ? <span className="italic truncate">“{fact.anchorQuote}”</span> : null}
          {fact.issueNumber != null ? (
            <button
              type="button"
              onClick={() => navigate(`/pipeline/series/${seriesId}/manuscript/${fact.issueNumber}`)}
              className="ml-auto inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-gray-400 hover:text-white border border-port-border shrink-0"
              title="Open the issue where this fact is established"
            >
              <BookOpen size={11} /> Issue {fact.issueNumber}
            </button>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Balance simulator for a board game: many seeded bot-vs-bot matches of the saved rules, summarised as win rates, length, usage and balance flags.
 *
 * Runs in the browser in small slices between paints (a yield, not a poll),
 * so a long run keeps the page responsive and can be stopped. The previous
 * run's win rates stay beside the new ones so a rules tweak can be compared.
 * Match `i` uses seed `seed + i`; the Play tab replays any of them.
 */

import { useRef, useState } from 'react';
import { AlertTriangle, FlaskConical, Pause } from '../icons';
import { createTabletopSimulation, TABLETOP_BOT_LABELS, TABLETOP_BOTS, TABLETOP_LIMITS, TABLETOP_SIM_LIMITS } from '../../lib/tabletop.js';
import useMounted from '../../hooks/useMounted.js';
import { NoEngine, playerRange, useTabletopEngine } from './TabletopPlayPanel.jsx';

const SLICE_MATCHES = 10;
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const pct = (n) => `${Math.round(n * 1000) / 10}%`;
const num = (n) => (Math.round(n * 10) / 10).toString();
const yieldToPaint = () => new Promise((resolve) => { setTimeout(resolve, 0); });

export default function TabletopSimulatePanel({ game }) {
  const { engine, problem } = useTabletopEngine(game);
  const range = playerRange(game);
  const [players, setPlayers] = useState(range.min);
  const [matches, setMatches] = useState(TABLETOP_SIM_LIMITS.DEFAULT_MATCHES);
  const [seed, setSeed] = useState(1);
  const [seats, setSeats] = useState(() => Array(TABLETOP_LIMITS.PLAYERS_MAX).fill(TABLETOP_BOTS[1]));
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [previous, setPrevious] = useState(null);
  const [error, setError] = useState(null);
  const stopRef = useRef(false);
  // Synchronous lock: a second click can arrive before React swaps in the Stop button.
  const runningRef = useRef(false);
  const mountedRef = useMounted();
  const playerCount = Math.min(range.max, Math.max(range.min, players));

  const simulate = async () => {
    setError(null);
    stopRef.current = false;
    let sim;
    try {
      sim = createTabletopSimulation(game.rules, game, {
        matches, players: playerCount, bots: seats.slice(0, playerCount), seed,
      });
    } catch (err) {
      setError(err.message);
      return;
    }
    setPrevious(result);
    setResult(null);
    setProgress({ completed: 0, total: sim.total });
    for (;;) {
      if (!mountedRef.current) return;
      const step = sim.runBatch(SLICE_MATCHES);
      if (!mountedRef.current) return;
      setProgress({ completed: step.completed, total: step.total });
      if (step.done || stopRef.current) break;
      await yieldToPaint();
    }
    if (!mountedRef.current) return;
    setResult(sim.result());
    setProgress(null);
  };

  const run = async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      await simulate();
    } finally {
      runningRef.current = false;
    }
  };

  if (!engine) return <NoEngine game={game} problem={problem} />;
  const running = Boolean(progress);

  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="Simulation setup">
        <div className="grid gap-3 sm:grid-cols-3">
          <div>
            <label htmlFor="tabletop-sim-players" className="mb-1 block text-xs text-gray-400">Players</label>
            <select id="tabletop-sim-players" value={playerCount} onChange={(e) => setPlayers(Number(e.target.value))} disabled={running} className={INPUT}>
              {Array.from({ length: range.max - range.min + 1 }, (_, i) => range.min + i).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tabletop-sim-matches" className="mb-1 block text-xs text-gray-400">Matches</label>
            <input
              id="tabletop-sim-matches"
              type="number"
              min={1}
              max={TABLETOP_SIM_LIMITS.MATCHES_MAX}
              value={matches}
              disabled={running}
              onChange={(e) => setMatches(Math.max(1, Math.min(TABLETOP_SIM_LIMITS.MATCHES_MAX, Number(e.target.value) || 1)))}
              className={INPUT}
            />
          </div>
          <div>
            <label htmlFor="tabletop-sim-seed" className="mb-1 block text-xs text-gray-400">First seed</label>
            <input id="tabletop-sim-seed" type="number" min={1} value={seed} disabled={running} onChange={(e) => setSeed(Math.max(1, Number(e.target.value) || 1))} className={INPUT} />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {Array.from({ length: playerCount }, (_, i) => (
            <div key={i} className="min-w-[9rem]">
              <label htmlFor={`tabletop-sim-seat-${i}`} className="mb-1 block text-xs text-gray-400">Seat {i + 1}</label>
              <select
                id={`tabletop-sim-seat-${i}`}
                value={seats[i] || TABLETOP_BOTS[1]}
                disabled={running}
                onChange={(e) => setSeats((s) => {
                  const next = s.slice();
                  while (next.length <= i) next.push(TABLETOP_BOTS[1]);
                  next[i] = e.target.value;
                  return next;
                })}
                className={INPUT}
              >
                {TABLETOP_BOTS.map((bot) => <option key={bot} value={bot}>{TABLETOP_BOT_LABELS[bot]}</option>)}
              </select>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {running ? (
            <button
              type="button"
              onClick={() => { stopRef.current = true; }}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-4 py-2 text-sm text-gray-300 hover:text-white"
            >
              <Pause className="h-4 w-4" aria-hidden="true" /> Stop
            </button>
          ) : (
            <button type="button" onClick={run} className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-port-accent px-4 py-2 text-sm font-medium text-white">
              <FlaskConical className="h-4 w-4" aria-hidden="true" /> Run simulation
            </button>
          )}
          {progress ? (
            <span className="text-sm text-gray-400" aria-live="polite">{progress.completed} / {progress.total} matches</span>
          ) : null}
        </div>
        <p className="text-xs text-gray-500">
          Use the same bot in every seat to measure turn-order balance; mix bots to check that skill beats luck.
        </p>
        {error ? <p role="alert" className="text-sm text-port-error">{error}</p> : null}
      </section>

      {result ? <SimulationResult result={result} previous={previous} /> : null}
    </div>
  );
}

function SimulationResult({ result, previous }) {
  const comparable = previous && previous.players === result.players;
  return (
    <div className="space-y-4">
      {result.flags.length ? (
        <section className="space-y-1 rounded-xl border border-port-warning/50 bg-port-card p-4" aria-label="Balance flags">
          {result.flags.map((flag) => (
            <p key={flag} className="flex items-start gap-2 text-sm text-port-warning">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> {flag}
            </p>
          ))}
        </section>
      ) : (
        <p className="rounded-xl border border-port-border bg-port-card p-4 text-sm text-port-success">No balance flags in this run.</p>
      )}

      <section className="rounded-xl border border-port-border bg-port-card p-4" aria-label="Results">
        <p className="mb-3 text-sm text-gray-300">
          {result.matches} matches · {num(result.avgRounds)} rounds and {num(result.avgMoves)} moves on average · {result.draws} draws · {result.stalled} stalled
          {result.errors ? ` · ${result.errors} failed` : ''}
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[28rem] text-left text-sm">
            <thead className="text-xs text-gray-400">
              <tr>
                <th className="py-1 pr-3 font-normal">Seat</th>
                <th className="py-1 pr-3 font-normal">Bot</th>
                <th className="py-1 pr-3 font-normal">Win rate</th>
                {comparable ? <th className="py-1 pr-3 font-normal">Previous run</th> : null}
                {result.scoreResource ? <th className="py-1 font-normal">Avg score</th> : null}
              </tr>
            </thead>
            <tbody>
              {result.seats.map((s, i) => (
                <tr key={s.seat} className="border-t border-port-border text-gray-200">
                  <td className="py-1.5 pr-3">{s.seat}</td>
                  <td className="py-1.5 pr-3">{TABLETOP_BOT_LABELS[s.bot]}</td>
                  <td className="py-1.5 pr-3 font-semibold text-white">{pct(s.winRate)}</td>
                  {comparable ? <td className="py-1.5 pr-3 text-gray-400">{pct(previous.seats[i].winRate)}</td> : null}
                  {result.scoreResource ? <td className="py-1.5">{num(s.avgScore)}</td> : null}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        <UsageList title="Actions per match" rows={result.actions.map((a) => ({ key: a.id, name: a.name, value: a.perMatch }))} />
        <UsageList title="Cards played per match" rows={result.cards.map((c) => ({ key: c.componentId, name: c.name, value: c.perMatch }))} empty="No cards were played." />
      </div>
    </div>
  );
}

function UsageList({ title, rows, empty = 'Nothing to show.' }) {
  return (
    <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-4" aria-label={title}>
      <h3 className="mb-2 font-semibold text-white">{title}</h3>
      {rows.length ? (
        <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
          {rows.map((row) => (
            <li key={row.key} className="flex justify-between gap-3 text-gray-300">
              <span className="min-w-0 break-words">{row.name}</span>
              <span className="shrink-0 font-mono text-white">{num(row.value)}</span>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-gray-500">{empty}</p>}
    </section>
  );
}

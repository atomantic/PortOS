/**
 * Play a board game on the computer from its saved rules spec: hot-seat humans and bots, legal moves as buttons, zones, resources and a log.
 *
 * The match runs entirely in the browser on the shared engine. Each move
 * produces a new state, kept as history so Undo steps back to the last human
 * decision. Bot seats move on a short local timer (a pacing delay so a person
 * can follow along, not a poll) that pauses with the Pause button.
 *
 * Hot-seat visibility: a zone visible to its owner is shown face up only for
 * the player whose turn it is; hidden zones always show a count.
 */

import { useEffect, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Bot, Pause, Play, RotateCcw, Undo2, User } from '../icons';
import MediaImage from '../MediaImage';
import DraftNumber from '../ui/DraftNumber';
import {
  chooseTabletopMove, createTabletopEngine, TABLETOP_BOT_LABELS, TABLETOP_BOTS, TABLETOP_LIMITS, tabletopDecisionRandom,
} from '../../lib/tabletop.js';

const BOT_DELAY_MS = 450;
const HUMAN = 'human';
const SEAT_LABELS = { [HUMAN]: 'Human', ...TABLETOP_BOT_LABELS };

function seatKindAt(seats, index) {
  return seats[index] || (index === 0 ? HUMAN : TABLETOP_BOTS[1]);
}
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const BUTTON = 'inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 py-2 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50';

const randomSeed = () => Math.floor(Math.random() * 1_000_000) + 1;

/** The engine for the saved rules, or the reason there isn't one. */
export function useTabletopEngine(game) {
  return useMemo(() => {
    if (!game.rules) return { engine: null, problem: 'This game has no rules spec yet.' };
    try {
      return { engine: createTabletopEngine(game.rules, game), problem: null };
    } catch (err) {
      return { engine: null, problem: err.message };
    }
  }, [game]);
}

export function playerRange(game) {
  const cap = TABLETOP_LIMITS.PLAYERS_MAX;
  const min = Math.min(cap, Math.max(1, game.players.min || 2));
  // An omitted maximum still offers a small table; a declared one is kept,
  // and the maximum never falls below the minimum (a min above 8 used to
  // produce an empty player dropdown).
  const declared = game.players.max || Math.max(min, 4);
  return { min, max: Math.min(cap, Math.max(min, declared)) };
}

export function NoEngine({ game, problem }) {
  return (
    <div className="mx-auto max-w-xl rounded-xl border border-dashed border-port-border p-6 text-center text-sm text-gray-400">
      <p className="mb-3">{problem}</p>
      <Link to={`/tabletop/${game.id}/rules`} className="inline-flex min-h-[44px] items-center rounded-lg border border-port-border px-3 text-port-accent hover:border-port-accent">
        Open the rules spec
      </Link>
    </div>
  );
}

export default function TabletopPlayPanel({ game }) {
  const { engine, problem } = useTabletopEngine(game);
  const range = playerRange(game);
  const [players, setPlayers] = useState(range.min);
  const [seats, setSeats] = useState(() => [HUMAN, ...Array(TABLETOP_LIMITS.PLAYERS_MAX - 1).fill(TABLETOP_BOTS[1])]);
  const [seed, setSeed] = useState(randomSeed);
  const [history, setHistory] = useState(null);
  const [paused, setPaused] = useState(false);
  const [moveError, setMoveError] = useState(null);
  const rulesKey = useMemo(() => JSON.stringify(game.rules ?? null), [game.rules]);
  const [matchRulesKey, setMatchRulesKey] = useState(rulesKey);
  const playerCount = Math.min(range.max, Math.max(range.min, players));

  // A rules spec saved elsewhere can remove a phase or add a zone that the
  // running match was built on. Drop that match before MatchView renders it
  // against the new engine; unrelated game edits leave the rules key unchanged.
  if (matchRulesKey !== rulesKey) {
    setMatchRulesKey(rulesKey);
    setHistory(null);
    setMoveError(null);
    setPaused(false);
  }

  const state = history?.at(-1) || null;
  const seatKind = state ? seatKindAt(seats, state.current) : null;
  const botTurn = Boolean(state && !state.over && seatKind !== HUMAN);

  const start = () => {
    setMoveError(null);
    setPaused(false);
    try {
      setHistory([engine.newMatch({ players: playerCount, seed })]);
    } catch (err) {
      setHistory(null);
      setMoveError(err.message);
      setPaused(true);
    }
  };

  const apply = (move) => {
    try {
      const next = engine.applyMove(state, move);
      setHistory((h) => [...h, next]);
      setMoveError(null);
    } catch (err) {
      setMoveError(err.message);
      setPaused(true);
    }
  };

  // Bot pacing timer — local presentation delay, cleared on every state change.
  useEffect(() => {
    if (!botTurn || paused || !engine) return undefined;
    const timer = setTimeout(() => {
      try {
        const move = chooseTabletopMove(engine, state, seatKind, tabletopDecisionRandom(state.seed, state.moves));
        if (!move) return;
        const next = engine.applyMove(state, move);
        setHistory((h) => [...h, next]);
        setMoveError(null);
      } catch (err) {
        setMoveError(err.message);
        setPaused(true);
      }
    }, BOT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [botTurn, paused, engine, state, seatKind]);

  const undo = () => {
    setMoveError(null);
    setHistory((h) => {
      // Step back to the previous state where a human was to move.
      for (let i = h.length - 2; i >= 0; i -= 1) {
        if (seatKindAt(seats, h[i].current) === HUMAN && !h[i].over) return h.slice(0, i + 1);
      }
      return h.slice(0, 1);
    });
  };

  if (!engine) return <NoEngine game={game} problem={problem} />;

  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="Match setup">
        <div className="grid gap-3 sm:grid-cols-[8rem_10rem_minmax(0,1fr)]">
          <div>
            <label htmlFor="tabletop-play-players" className="mb-1 block text-xs text-gray-400">Players</label>
            <select id="tabletop-play-players" value={playerCount} onChange={(e) => setPlayers(Number(e.target.value))} className={INPUT}>
              {Array.from({ length: range.max - range.min + 1 }, (_, i) => range.min + i).map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor="tabletop-play-seed" className="mb-1 block text-xs text-gray-400">Seed</label>
            <DraftNumber value={seed} min={1} integer onCommit={setSeed}>
              {(field) => <input id="tabletop-play-seed" type="number" className={INPUT} {...field} />}
            </DraftNumber>
          </div>
          <div className="flex min-w-0 flex-wrap gap-2">
            {Array.from({ length: playerCount }, (_, i) => (
              <div key={i} className="min-w-[9rem]">
                <label htmlFor={`tabletop-seat-${i}`} className="mb-1 block text-xs text-gray-400">Player {i + 1}</label>
                <select
                  id={`tabletop-seat-${i}`}
                  value={seatKindAt(seats, i)}
                  onChange={(e) => setSeats((s) => {
                    const next = s.slice();
                    while (next.length <= i) next.push(TABLETOP_BOTS[1]);
                    next[i] = e.target.value;
                    return next;
                  })}
                  className={INPUT}
                >
                  {[HUMAN, ...TABLETOP_BOTS].map((kind) => <option key={kind} value={kind}>{SEAT_LABELS[kind]}</option>)}
                </select>
              </div>
            ))}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={start} className="port-btn port-btn-primary min-h-[44px] gap-2">
            <Play className="h-4 w-4" aria-hidden="true" /> {state ? 'Restart' : 'Start match'}
          </button>
          <button type="button" onClick={() => setSeed(randomSeed())} className={BUTTON}>
            <RotateCcw className="h-4 w-4" aria-hidden="true" /> New seed
          </button>
          {state ? (
            <>
              <button type="button" onClick={undo} disabled={history.length < 2} className={BUTTON}>
                <Undo2 className="h-4 w-4" aria-hidden="true" /> Undo
              </button>
              <button type="button" onClick={() => setPaused((p) => !p)} disabled={!botTurn && !paused} className={BUTTON}>
                <Pause className="h-4 w-4" aria-hidden="true" /> {paused ? 'Resume bots' : 'Pause bots'}
              </button>
            </>
          ) : null}
        </div>
        <p className="text-xs text-gray-500">The same seed replays the same shuffles and dice, so a match from Simulate can be replayed here.</p>
      </section>

      {!state && moveError ? <p role="alert" className="text-sm text-port-error">{moveError}</p> : null}
      {state ? <MatchView engine={engine} state={state} seats={seats} onMove={apply} moveError={moveError} /> : null}
    </div>
  );
}

function MatchView({ engine, state, seats, onMove, moveError }) {
  const moves = engine.legalMoves(state);
  const human = seatKindAt(seats, state.current) === HUMAN;
  const phase = engine.phases[state.phase];
  const maxRounds = engine.rules.end.maxRounds;
  const shared = engine.zones.filter((z) => z.owner === 'shared');
  const personal = engine.zones.filter((z) => z.owner === 'player');

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="min-w-0 space-y-4">
        <section className="rounded-xl border border-port-border bg-port-card p-4" aria-label="Turn" aria-live="polite">
          {state.over ? (
            <p className="text-lg font-semibold text-white">
              {state.draw ? 'Draw' : `Player ${state.winners[0] + 1} wins`}
              <span className="ml-2 text-sm font-normal text-gray-400">{state.endReason} · round {state.round}</span>
            </p>
          ) : (
            <p className="text-white">
              <span className="font-semibold">Player {state.current + 1}</span>
              <span className="text-gray-400"> · {phase.name} · round {state.round} of {maxRounds}</span>
              {!human ? <span className="ml-2 text-sm text-gray-400">({TABLETOP_BOT_LABELS[seatKindAt(seats, state.current)]} thinking…)</span> : null}
            </p>
          )}
          {moveError ? <p role="alert" className="mt-2 text-sm text-port-error">{moveError}</p> : null}
          {human && !state.over ? (
            <div className="mt-3 flex flex-wrap gap-2">
              {moves.map((move) => (
                <button
                  key={`${move.action}-${move.componentId || ''}`}
                  type="button"
                  onClick={() => onMove(move)}
                  className="inline-flex min-h-[44px] max-w-full items-center rounded-lg border border-port-accent/60 px-3 py-2 text-left text-sm text-white hover:bg-port-accent/20"
                >
                  <span className="break-words">{move.label}</span>
                </button>
              ))}
            </div>
          ) : null}
        </section>

        {shared.length ? (
          <section className="space-y-3 rounded-xl border border-port-border bg-port-card p-4" aria-label="Table">
            <h3 className="font-semibold text-white">Table</h3>
            {shared.map((zone) => <ZoneView key={zone.id} engine={engine} state={state} zone={zone} player={state.current} faceUp={zone.visibility === 'public'} />)}
          </section>
        ) : null}

        <div className="grid gap-4 md:grid-cols-2">
          {state.players.map((p, i) => (
            <section
              key={i}
              aria-label={`Player ${i + 1}`}
              className={`min-w-0 space-y-2 rounded-xl border bg-port-card p-4 ${i === state.current && !state.over ? 'border-port-accent' : 'border-port-border'}`}
            >
              <h3 className="flex items-center gap-2 font-semibold text-white">
                {seatKindAt(seats, i) === HUMAN ? <User className="h-4 w-4" aria-hidden="true" /> : <Bot className="h-4 w-4" aria-hidden="true" />}
                Player {i + 1}
                {state.over && state.winners.includes(i) && !state.draw ? <span className="text-xs font-normal text-port-success">winner</span> : null}
              </h3>
              {engine.resources.length ? (
                <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {engine.resources.map((r) => (
                    <div key={r.id} className="flex gap-1">
                      <dt className="text-gray-400">{r.name}</dt>
                      <dd className="font-semibold text-white">{p.resources[r.id]}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {personal.map((zone) => (
                <ZoneView
                  key={zone.id}
                  engine={engine}
                  state={state}
                  zone={zone}
                  player={i}
                  faceUp={zone.visibility === 'public' || (zone.visibility === 'owner' && (state.over || (i === state.current && seatKindAt(seats, i) === HUMAN)))}
                />
              ))}
            </section>
          ))}
        </div>
      </div>

      <section className="min-w-0 rounded-xl border border-port-border bg-port-card p-4" aria-label="Log">
        <h3 className="mb-2 font-semibold text-white">Log</h3>
        <ol className="max-h-[32rem] space-y-1 overflow-y-auto text-xs text-gray-300">
          {state.log.slice(-80).reverse().map((entry, i) => (
            <li key={`${state.log.length - i}`} className="break-words">
              <span className="text-gray-500">R{entry.round} </span>{entry.text}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

function ZoneView({ engine, state, zone, player, faceUp }) {
  const cards = engine.cardsIn(state, zone.id, player);
  return (
    <div className="min-w-0">
      <div className="mb-1 text-xs text-gray-400">{zone.name} · {cards.length}</div>
      {faceUp && cards.length ? (
        <ul className="flex flex-wrap gap-1">
          {cards.length > 40 ? <li className="self-center text-xs text-gray-500">+{cards.length - 40} more</li> : null}
          {cards.slice(-40).map((card) => {
            const component = engine.component(card.componentId);
            return (
              <li
                key={card.uid}
                title={component?.text || component?.name}
                className="flex max-w-[10rem] items-center gap-1 rounded border border-port-border bg-port-bg px-1.5 py-1 text-xs text-white"
              >
                {component?.primaryImageRef ? (
                  <MediaImage thumbnail loading="lazy" src={`/data/images/${encodeURIComponent(component.primaryImageRef)}`} alt="" className="h-6 w-5 shrink-0 rounded-sm object-cover" />
                ) : null}
                <span className="truncate">{component?.name || card.componentId}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

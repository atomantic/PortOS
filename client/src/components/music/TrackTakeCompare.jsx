/**
 * TrackTakeCompare — hear two takes of a track from the same second.
 *
 * Both takes stay loaded; one switch moves playback to the other at the current
 * position. The shared `place` survives a switch to a shorter take and back.
 */

import { useRef, useState } from 'react';
import { ArrowLeftRight, Pause, Play } from '../icons';
import { formatTimecode, timeAgo } from '../../lib/formatters';
import { trackAudioUrl } from '../../services/apiTracks.js';

const SIDES = ['a', 'b'];

const RATING_WORDS = { up: 'liked', down: 'disliked' };
const takeLabel = (take) => [take.title || take.engine || take.source || 'Take', take.createdAt ? timeAgo(take.createdAt) : '', RATING_WORDS[take.rating]]
  .filter(Boolean).join(' · ');

export default function TrackTakeCompare({ takes, activeFilename }) {
  const [chosen, setChosen] = useState({});
  const [side, setSide] = useState('a');
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [durations, setDurations] = useState({});
  const players = useRef({});
  const audible = useRef(null);
  const place = useRef(0);

  const find = (id) => takes.find((take) => take.id === id);
  const first = find(chosen.a) ?? takes.find((take) => take.audioFilename === activeFilename) ?? takes[0];
  const second = find(chosen.b) ?? takes.find((take) => take.id !== first?.id);
  if (!first || !second) return null;
  const pair = { a: first, b: second };
  const duration = durations[side] ?? pair[side].durationSec ?? 0;

  // Where the audible take is, unless it ran out before the place we were holding.
  const currentPlace = () => {
    const player = players.current[side];
    if (!player) return place.current;
    place.current = player.ended && place.current > player.currentTime ? place.current : player.currentTime;
    return place.current;
  };
  const start = (player) => {
    audible.current = player;
    setPlaying(true);
    // A refusal from a take already switched away from says nothing about this one.
    Promise.resolve(player.play()).catch(() => { if (audible.current === player) setPlaying(false); });
  };
  const pause = () => {
    currentPlace();
    players.current[side]?.pause();
    setPlaying(false);
  };
  const toggle = () => {
    const player = players.current[side];
    if (!player) return;
    if (playing) pause();
    else start(player);
  };
  const moveTo = (player, at) => {
    player.currentTime = Number.isFinite(player.duration) ? Math.min(at, player.duration) : at;
  };
  const switchSide = () => {
    const at = currentPlace();
    const next = side === 'a' ? 'b' : 'a';
    players.current[side]?.pause();
    const player = players.current[next];
    setSide(next);
    setPosition(at);
    if (!player) return;
    moveTo(player, at);
    // Past the end of a shorter take there is nothing to play; the place is kept.
    if (playing && !(player.duration <= at)) start(player);
    else setPlaying(false);
  };
  const seek = (at) => {
    place.current = at;
    setPosition(at);
    const player = players.current[side];
    if (player) moveTo(player, at);
  };
  const choose = (key, id) => {
    pause();
    setChosen({ a: first.id, b: second.id, [key]: id });
  };

  return (
    <section aria-label="Compare takes" className="@container space-y-2 rounded border border-port-border p-2">
      <div className="grid grid-cols-1 gap-2 @sm:grid-cols-2">
        {SIDES.map((key) => (
          <div key={key} className="min-w-0">
            <label htmlFor={`take-compare-${key}`} className={`mb-0.5 block text-[10px] uppercase tracking-wider ${side === key ? 'text-port-accent' : 'text-port-text-muted'}`}>
              Take {key.toUpperCase()}{side === key ? ' (listening)' : ''}
            </label>
            <select id={`take-compare-${key}`} value={pair[key].id} onChange={(event) => choose(key, event.target.value)}
              className="w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs text-port-text">
              {takes.map((take) => <option key={take.id} value={take.id}>{takeLabel(take)}</option>)}
            </select>
            <audio
              key={pair[key].audioFilename}
              data-testid={`take-compare-audio-${key}`}
              ref={(node) => { players.current[key] = node; }}
              src={trackAudioUrl(pair[key].audioFilename)}
              preload="auto"
              onLoadedMetadata={(event) => {
                const player = event.currentTarget;
                if (Number.isFinite(player.duration)) setDurations((prev) => ({ ...prev, [key]: player.duration }));
                moveTo(player, place.current);
              }}
              onTimeUpdate={(event) => { if (key === side && !event.currentTarget.ended) setPosition(event.currentTarget.currentTime); }}
              onEnded={() => { if (key === side) setPlaying(false); }}
            />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" onClick={toggle} aria-label={playing ? 'Pause comparison' : 'Play comparison'} className="port-studio-btn text-xs pointer-coarse:min-h-11 pointer-coarse:min-w-11">
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
        </button>
        <button type="button" onClick={switchSide} className="port-studio-btn text-xs text-port-accent pointer-coarse:min-h-11">
          <ArrowLeftRight className="h-3.5 w-3.5" /> Switch to {side === 'a' ? 'B' : 'A'}
        </button>
        <input type="range" aria-label="Comparison position" min={0} max={Math.max(duration, position)} step={0.1} value={position}
          onChange={(event) => seek(Number(event.target.value))} className="min-w-24 flex-1 accent-port-accent" />
        <span className="text-[11px] tabular-nums text-port-text-muted">{formatTimecode(position)}</span>
      </div>
    </section>
  );
}

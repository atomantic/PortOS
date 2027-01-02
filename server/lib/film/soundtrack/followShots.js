/** Follow shots (#25765): the part of one full-length sound each Film shot keeps, and where those parts play once the plan has changed. */

// Pure and shared by the editor and the server, so the panel, rehearsal and the cut read one layout.
// A track with `followShots` plays a file built from these parts; its own file is only the source.

import { filmDefaultTake } from '../filmScript.js';
import { filmShotSourceWindow } from '../retime/shotSourceWindow.js';
import { round3 } from '../../primitives/roundNumber.js';

/** Most pieces one track keeps, counting those of removed shots. */
export const FOLLOW_PIECES_MAX = 5000;

// Two parts this close to continuous in the source are one part: saved times are rounded to the millisecond.
const CONTIGUOUS_SEC = 0.0015;
const MIN_PART_SEC = 0.001;
// Two shots' parts this far apart in the source, a frame at 24 fps, still join on a merge.
const JOIN_SEC = 1 / 24;

/** Only a film-wide score or effects sound can follow its shots; an anchored cue already moves with one. */
export const canFollowShots = (track) => (track.role === 'score' || track.role === 'effects') && !track.anchorShotId;

const lengthOf = (shot) => shot.endSec - shot.startSec;

// The take second a piece is measured from. A reversed shot plays towards its clip start, so a piece shorter than the shot ends before reaching it.
const clipAnchor = ({ startSec, rate, reversed }, shotSec, pieceSec) => (reversed ? startSec + (shotSec - pieceSec) * rate : startSec);

/**
 * The piece of the source each shot of the current plan plays, for turning Follow shots on. `offsetSec` is where the source
 * starts in the film, `sourceSec` how much of it plays (omit when unknown). A shot past either end of the source gets no piece.
 */
export function followShotsPieces(plan, finishing, { offsetSec = 0, sourceSec = Infinity } = {}) {
  return plan.scenes.flatMap((shot) => {
    const inSec = shot.startSec - offsetSec;
    const endSec = Math.min(inSec + lengthOf(shot), sourceSec);
    if (endSec - Math.max(0, inSec) < MIN_PART_SEC) return [];
    const take = filmDefaultTake(shot)?.filename;
    const durationSec = round3(endSec - inSec);
    const clip = filmShotSourceWindow(shot, finishing?.shots?.[shot.sceneId]);
    return [{
      shotId: shot.sceneId, inSec: round3(inSec), durationSec,
      clipStartSec: Math.max(0, round3(clipAnchor(clip, lengthOf(shot), durationSec))), ...(take ? { take } : {}),
    }];
  });
}

// The film moves inside the source with the picture: a clip that now starts later uses sound from later in its piece.
function pieceShift(shot, clip, piece) {
  if (piece.take !== filmDefaultTake(shot)?.filename) return 0;
  const moved = clipAnchor(clip, lengthOf(shot), piece.durationSec) - piece.clipStartSec;
  return (clip.reversed ? -moved : moved) / clip.rate;
}

function shotPart(shot, entry, piece) {
  if (!piece) return null;
  const from = piece.inSec + pieceShift(shot, filmShotSourceWindow(shot, entry), piece);
  // Never past the piece's own ends, where the source holds a neighbouring shot's sound.
  const inSec = Math.max(from, piece.inSec, 0);
  const endSec = Math.min(from + lengthOf(shot), piece.inSec + piece.durationSec);
  return endSec - inSec < MIN_PART_SEC ? null : { atSec: shot.startSec + (inSec - from), inSec, durationSec: endSec - inSec };
}

/**
 * Lay the saved pieces out along `plan`: `{ durationSec, parts: [{ atSec, inSec, durationSec }], silentShotIds }`. The film is
 * silent between parts. Shots that still follow each other as they did in the source share one part, so an untouched run has no join.
 */
export function followShotsLayout(plan, finishing, followShots) {
  const pieces = new Map((followShots?.pieces ?? []).map((piece) => [piece.shotId, piece]));
  const parts = [];
  const silentShotIds = [];
  for (const shot of plan.scenes) {
    const part = shotPart(shot, finishing?.shots?.[shot.sceneId], pieces.get(shot.sceneId));
    if (!part) {
      silentShotIds.push(shot.sceneId);
      continue;
    }
    const run = parts.at(-1);
    const continues = run && Math.abs(run.atSec + run.durationSec - part.atSec) < CONTIGUOUS_SEC
      && Math.abs(run.inSec + part.atSec - run.atSec - part.inSec) < CONTIGUOUS_SEC;
    if (continues) run.durationSec = part.atSec + part.durationSec - run.atSec;
    else parts.push(part);
  }
  return {
    durationSec: round3(plan.scenes.at(-1)?.endSec ?? 0),
    parts: parts.map((part) => ({ atSec: round3(part.atSec), inSec: round3(part.inSec), durationSec: round3(part.durationSec) })),
    silentShotIds,
  };
}

/** The track that plays: the built file from the film's start, in place of the source and its own placement. */
export function followShotsTrack({ followShots: _follow, endSec: _end, fullEndSec: _full, ...track }, filename) {
  return { ...track, filename, offsetSec: 0 };
}

/**
 * The opposite of `splitFollowPiece`: one piece under `keptId` for two shots joined into `merged`. `first` and `second`
 * are `{ shot, entry }` as they were, `merged` the same after the merge, and `ownerId` the shot whose clip `merged` plays.
 * Two parts where the second starts in the source where the first ends join up. Otherwise the owner's piece (the other's
 * when it has none) keeps what its shot played, at its film time, the rest is silent, and `silenced` says that a part
 * was left out. `followShots` is the same object when neither shot has a piece.
 */
export function mergeFollowPiece(followShots, { first, second, merged, keptId, removedId, ownerId }) {
  // `from` is the source second that would play at the merged shot's start.
  const read = ({ shot, entry }, offsetSec) => {
    const piece = followShots.pieces?.find((item) => item.shotId === shot.sceneId);
    if (!piece) return piece;
    const own = piece.inSec + pieceShift(shot, filmShotSourceWindow(shot, entry), piece);
    // `playedEnd` is where the shot itself stopped in the source, short of the piece's end when it was trimmed.
    return { piece, from: own - offsetSec, end: piece.inSec + piece.durationSec, playedEnd: own + lengthOf(shot) };
  };
  const a = read(first, 0);
  const b = read(second, lengthOf(first.shot));
  const lead = (ownerId === second.shot.sceneId ? b : a) ?? a ?? b;
  const unchanged = { followShots, silenced: false };
  if (!lead) return unchanged;
  // Both pieces are of this track's one source. Their picture takes may differ: each shot has its own clip.
  // They join when both would play the same source second at the merged start, with no source missing between them.
  const joined = Boolean(a && b) && Math.abs(a.from - b.from) <= JOIN_SEC && b.piece.inSec <= a.end + JOIN_SEC;
  const base = joined ? a : lead;
  // The piece starts at what the merged shot plays, and never before the base piece's own start.
  const inSec = Math.max(base.piece.inSec, round3(base.from));
  // Zero, or negative for a silent lead; the clip start below carries it.
  const shift = Math.min(0, base.from - inSec);
  const totalSec = lengthOf(merged.shot);
  const clip = filmShotSourceWindow(merged.shot, merged.entry);
  // A part that does not join stops where its own shot did, so the rest of the merged shot is silent.
  let durationSec = (joined ? Math.max(a.end, b.end) : Math.min(base.end, base.playedEnd)) - inSec;
  // A reversed clip counts from the shot's end, so a piece longer than what can play would need a clip start before the take.
  if (clip.reversed) durationSec = Math.min(durationSec, totalSec + shift);
  durationSec = round3(durationSec);
  if (durationSec < MIN_PART_SEC) return unchanged;
  const take = filmDefaultTake(merged.shot)?.filename;
  // An unmoved piece measured from another take than the one the shot plays keeps saying so.
  const anchor = Math.abs(shift) < CONTIGUOUS_SEC && lead.piece.take !== take && base.piece.take !== take
    ? { clipStartSec: base.piece.clipStartSec, ...(base.piece.take ? { take: base.piece.take } : {}) }
    : {
      clipStartSec: Math.max(0, round3(clipAnchor(clip, totalSec, durationSec) - (clip.reversed ? -shift : shift) * clip.rate)),
      ...(take ? { take } : {}),
    };
  return {
    followShots: { ...followShots, pieces: [...followShots.pieces.filter((item) => item.shotId !== keptId && item.shotId !== removedId), {
      shotId: keptId, inSec, durationSec, ...anchor,
    }] },
    silenced: Boolean(a && b) && !joined,
  };
}

/**
 * Give the second half of a shot split at `firstSec` the rest of its piece, so the sound runs on across the new cut.
 * `shot` and `entry` are the shot and its finishing before the split. Returns the same object when the shot has no sound there.
 */
export function splitFollowPiece(followShots, shot, entry, { toId, firstSec }) {
  const piece = followShots.pieces?.find((item) => item.shotId === shot.sceneId);
  if (!piece || followShots.pieces.length >= FOLLOW_PIECES_MAX) return followShots;
  const clip = filmShotSourceWindow(shot, entry);
  const secondSec = lengthOf(shot) - firstSec;
  const inSec = piece.inSec + pieceShift(shot, clip, piece) + firstSec;
  const durationSec = Math.min(secondSec, piece.inSec + piece.durationSec - inSec);
  if (durationSec < MIN_PART_SEC) return followShots;
  // A reversed second half keeps the shot's clip start; a forward one starts after what the first half played.
  const second = { ...clip, startSec: clip.reversed ? clip.startSec : clip.startSec + firstSec * clip.rate };
  return { ...followShots, pieces: [...followShots.pieces.filter((item) => item.shotId !== toId), {
    ...piece, shotId: toId, inSec: round3(inSec), durationSec: round3(durationSec), clipStartSec: Math.max(0, round3(clipAnchor(second, secondSec, durationSec))),
  }] };
}

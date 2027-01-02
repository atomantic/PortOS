/**
 * Describes what an AI edit proposal does to a Video Timeline: each change with the cut edge to listen to, both lengths, and what else is affected.
 *
 * It compares the two lanes as they play, not the operations, so an operation that ends up changing nothing is not
 * listed and a fade that had to shrink with its clip is. Overlays, audio tracks and scene looks keep their absolute
 * times in a video-lane edit unless they are attached to a clip, so each is checked for a new start, for a different
 * picture under it and for the end of the cut.
 */

import { isWholeShotSignal } from '../musicVideo/signalTuning.js';
import { round3 } from '../primitives/roundNumber.js';
import { clipSourceTimeAt, playedDuration, resolvePlaybackSegment, segmentDuration } from './videoTimelineEdits.js';
import { timelineSourceOf } from './timelineProposal.js';

// Times closer than this are the same picture: less than a frame at any rate a cut can have.
const SAME_SEC = 0.002;

const differs = (a = 0, b = 0) => Math.abs(a - b) >= SAME_SEC / 2;
const clipNumber = (index) => `clip ${index + 1}`;

/** Each entry of a lane with its program-time window, and where a clip's held last frame begins. */
function laneSpans(entries, metaFor) {
  let at = 0;
  return entries.map((entry) => {
    const segment = resolvePlaybackSegment(entry.segment, timelineSourceOf(entry.segment, metaFor).durationSec);
    const startSec = at;
    at += segmentDuration(segment);
    return { ...entry, segment, startSec, endSec: at, heldFromSec: segment.type === 'still' ? startSec : startSec + playedDuration(segment) };
  });
}

const totalOf = (spans) => spans.at(-1)?.endSec ?? 0;

function shotAt(spans, sec) {
  const span = spans.find(({ endSec }) => sec < endSec);
  if (!span) return null;
  return { index: span.index, sourceSec: span.segment.type === 'still' ? 0 : clipSourceTimeAt(span.segment, sec - span.startSec) };
}

const sameShot = (a, b) => a?.index === b?.index && Math.abs((a?.sourceSec ?? 0) - (b?.sourceSec ?? 0)) < SAME_SEC;

/**
 * How far into an entry of `durationSec` the two cuts first show another picture under it, or null. The entry starts at
 * `wasSec` in one cut and at `nowSec` in the other. Only the part inside both cuts counts.
 */
function firstOtherPicture(before, after, { wasSec, nowSec, durationSec }) {
  const end = Math.min(durationSec, totalOf(before) - wasSec, totalOf(after) - nowSec);
  const edgesOf = (spans, startSec) => spans.flatMap((span) => [span.startSec - startSec, span.heldFromSec - startSec]);
  const edges = [...new Set([0, end, ...edgesOf(before, wasSec), ...edgesOf(after, nowSec)])]
    .filter((sec) => sec >= 0 && sec <= end).sort((a, b) => a - b);
  const at = edges.findIndex((from, i) => {
    const to = edges[i + 1];
    if (to === undefined || to - from < SAME_SEC) return false;
    const inset = (to - from) / 1000;
    return [from + inset, to - inset].some((sec) => !sameShot(shotAt(before, wasSec + sec), shotAt(after, nowSec + sec)));
  });
  return at < 0 ? null : edges[at];
}

/**
 * A base clip's entries in head-to-tail order: its place in the proposed cut, and each removed part with the moment of
 * the proposed cut where it would have played (`startSec` and `endSec` are that one moment).
 */
function partsOf(base, after, removed) {
  const kept = after.filter(({ index }) => index === base.index);
  const joinSec = (part) => {
    const sibling = kept.find((item) => item.part);
    if (sibling) return part === 'first' ? sibling.startSec : sibling.endSec;
    // After the nearest earlier clip that stayed where it was.
    return after.findLast((item) => item.index < base.index && !item.moved)?.endSec ?? 0;
  };
  const parts = [...kept, ...removed.filter(({ index }) => index === base.index).map((item) => {
    const at = joinSec(item.part);
    return { ...item, removed: true, startSec: at, endSec: at };
  })];
  // A moved second part can play first; the first part of a clip is still its head.
  return parts.sort((a, b) => Number(a.part === 'second') - Number(b.part === 'second'));
}

const removal = (index, part, text, originalAtSec, proposedAtSec) => ({
  kind: 'remove', index, part, text, originalAtSec: round3(originalAtSec), proposedAtSec: round3(proposedAtSec),
});
const removedText = (fromSec, toSec) => `Removed. It played from ${round3(fromSec)} s to ${round3(toSec)} s of the original cut`;

function clipChanges(base, parts, after) {
  const [head] = parts;
  const tail = parts.at(-1);
  if (parts.every((item) => item.removed)) {
    return [removal(base.index, null, removedText(base.startSec, base.endSec), base.startSec, head.startSec)];
  }
  const startAt = { originalAtSec: base.startSec, proposedAtSec: head.startSec };
  const endAt = { originalAtSec: base.endSec, proposedAtSec: tail.endSec };
  const changes = [];
  const add = (kind, text, at, part = null) => changes.push({
    kind, index: base.index, part, text, originalAtSec: round3(at.originalAtSec), proposedAtSec: round3(at.proposedAtSec),
  });
  const kept = parts.filter((item) => !item.removed);

  for (const item of kept.filter(({ moved }) => moved)) {
    const previous = after[after.indexOf(item) - 1];
    add('move', previous ? `Plays after ${clipNumber(previous.index)}` : 'Plays first', { ...startAt, proposedAtSec: item.startSec }, item.part);
  }
  if (base.segment.type === 'still') {
    const held = parts.reduce((sum, { segment }) => sum + segment.durationSec, 0);
    if (differs(held, base.segment.durationSec)) add('length', `Holds for ${round3(held)} s instead of ${round3(base.segment.durationSec)} s`, endAt);
  } else {
    const [startKey, endKey] = base.segment.reverse ? ['outSec', 'inSec'] : ['inSec', 'outSec'];
    for (const [key, item, at] of [[startKey, head, startAt], [endKey, tail, endAt]]) {
      if (item.removed || !differs(item.segment[key], base.segment[key])) continue;
      add('trim', `${key === 'inSec' ? 'In' : 'Out'} moves from ${round3(base.segment[key])} s to ${round3(item.segment[key])} s of its source`, at);
    }
  }
  if (parts.length === 2) {
    const { segment } = base;
    let playedSec = head.segment.durationSec;
    let left = '';
    if (segment.type !== 'still') {
      const endKey = segment.reverse ? 'inSec' : 'outSec';
      playedSec = playedDuration({ ...segment, [endKey]: head.segment[endKey] });
      const gap = segment.reverse ? head.segment.inSec - tail.segment.outSec : tail.segment.inSec - head.segment.outSec;
      if (gap >= SAME_SEC) left = ` and leaves out ${round3(gap)} s between the parts`;
      if (gap <= -SAME_SEC) left = ` and plays ${round3(-gap)} s in both parts`;
    }
    add('split', `Splits after ${round3(playedSec)} s${left}`, { originalAtSec: base.startSec + playedSec, proposedAtSec: head.endSec });
    const cut = base.startSec + playedSec;
    for (const item of parts.filter(({ removed }) => removed)) {
      const [from, to] = item.part === 'first' ? [base.startSec, cut] : [cut, base.endSec];
      changes.push(removal(base.index, item.part, removedText(from, to), from, item.startSec));
    }
  }
  for (const item of base.segment.type === 'still' ? [] : kept) {
    const [from, to] = [base.segment.volume ?? 1, item.segment.volume ?? 1];
    if (differs(from, to)) add('volume', `Volume goes from ${round3(from * 100)}% to ${round3(to * 100)}%`, { ...startAt, proposedAtSec: item.startSec }, item.part);
  }
  for (const item of kept) {
    // The two sides of a split have no fade unless the proposal adds one.
    const own = { fadeInSec: item === head ? base.segment.fadeInSec : 0, fadeOutSec: item === tail ? base.segment.fadeOutSec : 0 };
    for (const [key, name, at] of [
      ['fadeInSec', 'Fade in', { ...startAt, proposedAtSec: item.startSec }],
      ['fadeOutSec', 'Fade out', { ...endAt, proposedAtSec: item.endSec }],
    ]) {
      if (differs(item.segment[key], own[key])) add('fades', `${name} goes from ${round3(own[key] ?? 0)} s to ${round3(item.segment[key] ?? 0)} s`, at, item.part);
    }
  }
  return changes;
}

/** Cut effects, wipes and glitches that now join another clip, and effects timed from the start of a trimmed clip. */
function clipEffects(base, parts, before, after) {
  const { segment, index } = base;
  const affected = [];
  const add = (text, atSec) => affected.push({ lane: 'clip', index, kind: 'effect', text, atSec: round3(atSec) });
  const [head, tail] = [parts[0], parts.at(-1)];
  // A clip that is gone takes its effects with it, and its removal says so.
  if (parts.every((item) => item.removed)) return affected;
  const side = (item, step, partOfNeighbor, fields) => {
    const effects = Object.entries(fields).filter(([key]) => segment[key]).map(([, name]) => name);
    if (!effects.length) return;
    if (item.removed) {
      add(`Its ${effects.join(' and ')} ${effects.length > 1 ? 'go' : 'goes'} with the removed part`, item.startSec);
      return;
    }
    const was = before[index + step];
    const now = after[after.indexOf(item) + step];
    if (was?.index === now?.index && [undefined, null, partOfNeighbor].includes(now?.part)) return;
    const several = effects.length > 1;
    const names = `Its ${effects.join(' and ')}`;
    const text = now
      ? `${names} now ${several ? 'join' : 'joins'} ${clipNumber(now.index)}`
      : `${names} now ${several ? 'have' : 'has'} no clip to join`;
    add(text, step > 0 ? item.endSec : item.startSec);
  };
  side(head, -1, 'second', { transitionIn: 'glitch at its start', wipeIn: 'wipe at its start' });
  side(tail, 1, 'first', {
    ...(segment.cutEffect?.enabled === false ? {} : { cutEffect: 'cut effect' }),
    transitionOut: 'glitch at its end', wipeOut: 'wipe at its end',
  });
  const startKey = segment.reverse ? 'outSec' : 'inSec';
  const timed = segment.textEffect || (segment.glitches || []).some((glitch) => !isWholeShotSignal(glitch));
  if (timed && !head.removed && segment.type !== 'still' && differs(head.segment[startKey], segment[startKey])) {
    add('Its text and glitches keep their time from the start of the clip, so they play over other frames', head.startSec);
  }
  return affected;
}

/** How a video-lane edit reaches the other lanes. `proposed` has the overlays and audio with attached entries moved. */
function freeLaneEffects(project, proposed, before, after) {
  const [originalSec, proposedSec] = [totalOf(before), totalOf(after)];
  const timed = (lane, entries, moved) => (entries || []).map(({ startSec, durationSec, attachment }, index) => (
    { lane, index, wasSec: startSec || 0, nowSec: moved?.[index].startSec || 0, durationSec, attached: Boolean(attachment) }));
  const entries = [
    ...timed('overlay', project.overlays, proposed.overlays),
    ...timed('audio', project.audio?.tracks, proposed.audio?.tracks),
    ...(project.finishing?.scenes || []).map(({ startSec, endSec }, index) => (
      { lane: 'look', index, wasSec: startSec, nowSec: startSec, durationSec: endSec - startSec, attached: false })),
  ];
  return entries.flatMap(({ lane, index, wasSec, nowSec, durationSec, attached }) => {
    const [wasEndSec, endSec] = [wasSec + durationSec, nowSec + durationSec];
    const effects = [];
    const moved = differs(wasSec, nowSec);
    // `atSec` is a time of the proposed cut. A moved entry has the same moment elsewhere in the original one.
    const add = (kind, text, atSec) => effects.push({
      lane, index, kind, text, atSec: round3(atSec), ...(moved ? { originalAtSec: round3(atSec - nowSec + wasSec) } : {}),
    });
    if (moved) add('moves', `Moves with its clip from ${round3(wasSec)} s to ${round3(nowSec)} s`, nowSec);
    const played = wasSec < originalSec - SAME_SEC;
    if (nowSec >= proposedSec - SAME_SEC) {
      if (played) add('past-end', `Starts at ${round3(nowSec)} s, after the end of the proposed cut, so it no longer plays`, proposedSec);
      return effects;
    }
    if (!played) add('now-plays', `Starts at ${round3(nowSec)} s, which is now inside the cut, so it plays`, nowSec);
    const other = firstOtherPicture(before, after, { wasSec, nowSec, durationSec });
    if (other !== null) add('other-picture', `Plays over another picture from ${round3(nowSec + other)} s`, nowSec + other);
    const playsUntil = Math.min(wasEndSec, originalSec) - wasSec;
    if (endSec > proposedSec + SAME_SEC && playsUntil > proposedSec - nowSec + SAME_SEC) {
      add('cut-short', attached
        ? `Ends with the proposed cut and plays ${round3(playsUntil - (proposedSec - nowSec))} s less than now`
        : `Ends with the proposed cut, ${round3(playsUntil - (proposedSec - nowSec))} s earlier than now`, proposedSec);
    } else if (!attached && played && endSec >= originalSec - SAME_SEC && proposedSec > endSec + SAME_SEC) {
      add('stops-short', `Ends at ${round3(endSec)} s, ${round3(proposedSec - endSec)} s before the proposed cut does`, endSec);
    }
    return effects;
  });
}

/**
 * `items` and `removed` are the applied operations (`applyTimelineOperations`). Indexes count the clips of the original cut from 0.
 * Times are program seconds: `originalAtSec` and `proposedAtSec` are the same edge in each cut. `proposed` is
 * `settleProposedLanes`' answer for these items.
 */
export function describeTimelineProposal(project, items, metaFor, proposed, removed = []) {
  const before = laneSpans(project.segments.map((segment, index) => ({ index, part: null, segment })), metaFor);
  const after = laneSpans(items, metaFor);
  const clips = before.map((base) => ({ base, parts: partsOf(base, after, removed) }));
  return {
    originalSec: round3(totalOf(before)),
    proposedSec: round3(totalOf(after)),
    changes: clips.flatMap(({ base, parts }) => clipChanges(base, parts, after)),
    affected: [
      ...clips.flatMap(({ base, parts }) => clipEffects(base, parts, before, after)),
      ...freeLaneEffects(project, proposed, before, after),
    ],
  };
}

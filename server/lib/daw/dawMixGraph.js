/** Plan sample-aligned FFmpeg clip, sidechain, group, automation and master audio filters. */
import { DAW_SAMPLE_RATE as RATE } from './dawLimits.js';
import { atempoChain, AUDIO_NORM, fmtSec } from '../ffmpeg/audioFilters.js';

const samples = (seconds) => Math.round(seconds * RATE);
const resetClock = 'asetpts=N/SR/TB';
const trim = (start, end) => `atrim=start_sample=${samples(start)}:end_sample=${samples(end)}`;
const volume = (db) => `volume=${fmtSec(db)}dB`;
const mix = (count) => count === 1 ? 'anull' : `amix=inputs=${count}:duration=longest:dropout_transition=0:normalize=0`;
const dbToGain = (db) => 10 ** (db / 20);
const fmtNum = (value) => Number(value.toFixed(6)).toString();
const eqFilters = ({ lowDb, midDb, highDb }) => [
  lowDb && `bass=f=120:g=${fmtSec(lowDb)}`,
  midDb && `equalizer=f=1000:t=o:w=1:g=${fmtSec(midDb)}`,
  highDb && `treble=f=6000:g=${fmtSec(highDb)}`,
].filter(Boolean);

const activeCurve = (owner, target) => {
  const curve = owner?.automation?.[target];
  return curve?.enabled && curve.points?.length > 0 ? curve : null;
};

const isStaticallyMuted = (owner) => {
  const muteCurve = activeCurve(owner, 'muted');
  if (muteCurve) return muteCurve.points.every((point) => point.value === 1);
  return Boolean(owner?.muted);
};

/**
 * Split any linear pan segment that crosses 0 so left (`1 - max(0, pan)`) and
 * right (`1 + min(0, pan)`) stay exact piecewise-linear functions matching Web Audio.
 */
function expandPanPoints(points) {
  const expanded = [];
  for (let i = 0; i < points.length; i += 1) {
    const p0 = points[i];
    expanded.push(p0);
    const p1 = points[i + 1];
    if (!p1 || p0.shape === 'hold') continue;
    if ((p0.value < 0 && p1.value > 0) || (p0.value > 0 && p1.value < 0)) {
      const ratio = (0 - p0.value) / (p1.value - p0.value);
      expanded.push({ atSec: p0.atSec + ratio * (p1.atSec - p0.atSec), value: 0, shape: 'linear' });
    }
  }
  return expanded;
}

/**
 * Compile a piecewise linear/hold curve into a balanced binary tree of FFmpeg
 * `if(lt(t, split), left, right)` expressions so even 4,096 points stay shallow (depth <= 12).
 */
export function buildAutomationExpr(points, mapValue) {
  if (!points.length) return '1';
  if (points.length === 1) return fmtNum(mapValue(points[0].value));
  const segments = [
    { until: points[0].atSec, expr: fmtNum(mapValue(points[0].value)) },
  ];
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const v0 = mapValue(p0.value);
    const v1 = mapValue(p1.value);
    const span = p1.atSec - p0.atSec;
    let expr;
    if (p0.shape === 'hold' || span <= 0 || Math.abs(v1 - v0) < 1e-9) {
      expr = fmtNum(v0);
    } else {
      const slope = (v1 - v0) / span;
      expr = `(${fmtNum(v0)}+${fmtNum(slope)}*(t-${fmtNum(p0.atSec)}))`;
    }
    segments.push({ until: p1.atSec, expr });
  }
  segments.push({ until: Infinity, expr: fmtNum(mapValue(points[points.length - 1].value)) });

  const buildTree = (lo, hi) => {
    if (lo === hi) return segments[lo].expr;
    const mid = (lo + hi) >> 1;
    return `if(lt(t,${fmtNum(segments[mid].until)}),${buildTree(lo, mid)},${buildTree(mid + 1, hi)})`;
  };
  return buildTree(0, segments.length - 1);
}

const volumeExprFilter = (expr) => `volume='${expr}':eval=frame`;

function appendStripStage(filters, inputLabel, strip, outputLabel, prefix, { includePan = true, includeMute = true, preFilters = [], postFilters = [] } = {}) {
  const gainCurve = activeCurve(strip, 'gainDb');
  const panCurve = includePan ? activeCurve(strip, 'pan') : null;
  const muteCurve = includeMute ? activeCurve(strip, 'muted') : null;
  const gainFilter = gainCurve
    ? volumeExprFilter(buildAutomationExpr(gainCurve.points, dbToGain))
    : volume(strip.gainDb);
  const muteFilter = muteCurve
    ? volumeExprFilter(buildAutomationExpr(muteCurve.points, (v) => (v === 1 ? 0 : 1)))
    : null;
  const eq = eqFilters(strip.eq);

  if (!panCurve) {
    const staticPan = includePan && strip.pan
      ? `pan=stereo|c0=${fmtSec(1 - Math.max(0, strip.pan))}*c0|c1=${fmtSec(1 + Math.min(0, strip.pan))}*c1`
      : null;
    const chain = [...preFilters, gainFilter, staticPan, ...eq, muteFilter, ...postFilters].filter(Boolean);
    filters.push(`${inputLabel}${chain.length ? chain.join(',') : 'anull'}${outputLabel}`);
    return;
  }

  const panPoints = expandPanPoints(panCurve.points);
  const leftExpr = buildAutomationExpr(panPoints, (pan) => 1 - Math.max(0, pan));
  const rightExpr = buildAutomationExpr(panPoints, (pan) => 1 + Math.min(0, pan));
  const beforePan = [...preFilters, gainFilter].filter(Boolean);
  const afterPan = [...eq, muteFilter, ...postFilters].filter(Boolean);
  const l0 = `[${prefix}_pl0]`;
  const r0 = `[${prefix}_pr0]`;
  const l1 = `[${prefix}_pl1]`;
  const r1 = `[${prefix}_pr1]`;
  filters.push(`${inputLabel}${[...beforePan, 'channelsplit=channel_layout=stereo'].join(',')}${l0}${r0}`);
  filters.push(`${l0}${volumeExprFilter(leftExpr)}${l1}`);
  filters.push(`${r0}${volumeExprFilter(rightExpr)}${r1}`);
  const joinChain = ['join=inputs=2:channel_layout=stereo', ...afterPan].join(',');
  filters.push(`${l1}${r1}${joinChain}${outputLabel}`);
}

// The solo decision belongs to the session, even when exporting a subset. A
// muted bus silences its members and a solo bus makes its unmuted members audible.
export function selectDawLanes({ lanes, groups, importedCodeInert = false }, laneIds) {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const anySolo = lanes.some((lane) => lane.solo || lane.synthMix?.solo?.length > 0) || groups.some((group) => group.solo);
  const selected = laneIds && new Set(laneIds);
  return lanes.filter((lane) => {
    const group = byId.get(lane.groupId);
    const laneSolo = lane.solo || lane.synthMix?.solo?.length > 0;
    return (!selected || selected.has(lane.id)) && !isStaticallyMuted(lane) && !isStaticallyMuted(group)
      && (!anySolo || laneSolo || group?.solo)
      && (lane.clips.length || (!importedCodeInert && lane.kind === 'synth' && lane.synthSource?.trim()));
  });
}

function clipFilters(clip, delay) {
  const duration = samples(clip.durationSec);
  const playLength = Math.min(clip.durationSec, (clip.outSec - clip.inSec) / clip.playbackRate);
  return [
    AUDIO_NORM, trim(clip.inSec, clip.outSec), resetClock,
    clip.loop && `aloop=loop=-1:size=${samples(clip.outSec) - samples(clip.inSec)}`,
    atempoChain(clip.playbackRate),
    `atrim=end_sample=${duration}`, resetClock, volume(clip.gainDb),
    clip.fadeInSec && `afade=t=in:ss=0:ns=${samples(clip.fadeInSec)}`,
    clip.fadeOutSec && `afade=t=out:ss=${samples(Math.max(0, (clip.loop ? clip.durationSec : playLength) - clip.fadeOutSec))}:ns=${samples(clip.fadeOutSec)}`,
    delay && `adelay=${delay}S:all=1`,
  ].filter(Boolean).join(',');
}

/** Each lane is rendered separately to bound the number of inputs in one FFmpeg process. */
export function planDawLaneGraph(lane) {
  const byFile = new Map();
  for (const [index, clip] of lane.clips.entries()) {
    if (!byFile.has(clip.audioFilename)) byFile.set(clip.audioFilename, []);
    byFile.get(clip.audioFilename).push(index);
  }
  const inputs = [...byFile.keys()];
  const filters = [];
  for (const [input, indexes] of [...byFile.values()].entries()) {
    const labels = indexes.map((index) => `[in${index}]`).join('');
    const split = indexes.length === 1 ? 'anull' : `asplit=${indexes.length}`;
    filters.push(`[${input}:a:0]${split}${labels}`);
  }
  for (const [index, clip] of lane.clips.entries()) {
    // adelay allocates a buffer for its entire delay. Generate whole seconds of
    // leading silence so late clips don't allocate minutes of silence each.
    const delay = samples(clip.startSec);
    const residual = delay % RATE;
    const leading = delay - residual;
    const output = `[clip${index}]`;
    const placed = leading ? `[placed${index}]` : output;
    filters.push(`[in${index}]${clipFilters(clip, residual)}${placed}`);
    if (leading) {
      filters.push(`anullsrc=r=${RATE}:cl=stereo,atrim=end_sample=${leading},${AUDIO_NORM}[lead${index}]`);
      filters.push(`[lead${index}]${placed}concat=n=2:v=0:a=1,${resetClock}${output}`);
    }
  }
  const labels = lane.clips.map((_clip, index) => `[clip${index}]`).join('');
  appendStripStage(filters, labels, lane, '[out]', 'lane', { preFilters: [mix(lane.clips.length)] });
  return { inputs, graph: filters.join(';') };
}

/** Render the master and optional aligned, pre-master stems from the prepared lane inputs. */
export function planDawMixGraph({ lanes, groups, master, range, stems }) {
  const filters = [];
  const indexes = new Map(lanes.map((lane, index) => [lane.id, index]));
  const listeners = new Map();
  const buses = new Map();
  const prepared = new Set();
  // sidechaincompress needs matching frame sizes on both inputs at EOF.
  // Keep a full frame of lookahead after the last requested output sample.
  const frameSize = 1024;
  const paddedSamples = (Math.ceil(samples(range.endSec) / frameSize) + 1) * frameSize;


  for (const [index, lane] of lanes.entries()) {
    const key = indexes.get(lane.duckByLaneId);
    if (key === undefined || !lane.duckAmount) continue;
    if (!listeners.has(key)) listeners.set(key, []);
    listeners.get(key).push(index);
  }

  const prepare = (index) => {
    if (prepared.has(index)) return;
    const lane = lanes[index];
    const key = indexes.get(lane.duckByLaneId);
    const duck = key !== undefined && lane.duckAmount > 0;
    if (duck) prepare(key);
    filters.push(`[${index}:a:0]${AUDIO_NORM},apad,atrim=end_sample=${paddedSamples},asetnsamples=n=${frameSize}:p=1[p${index}]`);
    const output = `[d${index}]`;
    if (duck) {
      const ratio = fmtSec(1 + 11 * lane.duckAmount);
      filters.push(`[p${index}][key${index}]sidechaincompress=threshold=0.0625:ratio=${ratio}:attack=15:release=250${output}`);
    } else {
      filters.push(`[p${index}]anull${output}`);
    }
    const targets = listeners.get(index) || [];
    const taps = targets.map((target) => `[key${target}]`).join('');
    filters.push(`${output}${taps ? `asplit=${targets.length + 1}` : 'anull'}[lane${index}]${taps}`);
    prepared.add(index);
  };

  const byGroup = new Map(groups.map((group) => [group.id, group]));
  for (const [index, lane] of lanes.entries()) {
    prepare(index);
    const group = byGroup.get(lane.groupId);
    const key = group ? `group:${group.id}` : `lane:${lane.id}`;
    if (!buses.has(key)) buses.set(key, { id: group?.id ?? lane.id, kind: group ? 'group' : 'lane', group, inputs: [] });
    buses.get(key).inputs.push(`[lane${index}]`);
  }

  const outputs = [];
  const mixInputs = [];
  for (const [index, bus] of [...buses.values()].entries()) {
    const mixInput = `[bus${index}]`;
    const stem = `[stem${index}]`;
    mixInputs.push(mixInput);
    const busOut = stems ? `${mixInput}[prestem${index}]` : mixInput;
    const postFilters = stems ? ['asplit=2'] : [];
    if (bus.group) {
      appendStripStage(filters, bus.inputs.join(''), bus.group, busOut, `bus${index}`, {
        preFilters: [mix(bus.inputs.length)],
        postFilters,
      });
    } else {
      filters.push(`${bus.inputs.join('')}${[mix(bus.inputs.length), ...postFilters].join(',')}${busOut}`);
    }
    if (stems) {
      filters.push(`[prestem${index}]${trim(range.startSec, range.endSec)},${resetClock}${stem}`);
      outputs.push({ id: bus.id, kind: bus.kind, label: stem });
    }
  }
  const masterPost = [];
  // Oversample before limiting so the ceiling also accounts for inter-sample peaks.
  if (master.limiterTruePeak) masterPost.push('aresample=192000', 'alimiter=limit=0.794328:level=disabled:latency=1', AUDIO_NORM);
  masterPost.push(trim(range.startSec, range.endSec), resetClock);
  appendStripStage(filters, mixInputs.join(''), { ...master, pan: 0 }, '[mix]', 'master', {
    includePan: Boolean(activeCurve(master, 'pan')),
    includeMute: false,
    preFilters: [mix(mixInputs.length)],
    postFilters: masterPost,
  });
  return { graph: filters.join(';'), stems: outputs };
}

/** Plan sample-aligned FFmpeg clip, sidechain, group and master audio filters. */
import { DAW_SAMPLE_RATE as RATE } from './dawLimits.js';
import { atempoChain, AUDIO_NORM, fmtSec } from '../ffmpeg/audioFilters.js';

const samples = (seconds) => Math.round(seconds * RATE);
const resetClock = 'asetpts=N/SR/TB';
const trim = (start, end) => `atrim=start_sample=${samples(start)}:end_sample=${samples(end)}`;
const volume = (db) => `volume=${fmtSec(db)}dB`;
const mix = (count) => count === 1 ? 'anull' : `amix=inputs=${count}:duration=longest:dropout_transition=0:normalize=0`;
const eqFilters = ({ lowDb, midDb, highDb }) => [
  lowDb && `bass=f=120:g=${fmtSec(lowDb)}`,
  midDb && `equalizer=f=1000:t=o:w=1:g=${fmtSec(midDb)}`,
  highDb && `treble=f=6000:g=${fmtSec(highDb)}`,
].filter(Boolean);

const stripFilters = ({ gainDb, pan, eq }) => [
  volume(gainDb),
  pan && `pan=stereo|c0=${fmtSec(1 - Math.max(0, pan))}*c0|c1=${fmtSec(1 + Math.min(0, pan))}*c1`,
  ...eqFilters(eq),
].filter(Boolean);

// The solo decision belongs to the session, even when exporting a subset. A
// muted bus silences its members and a solo bus makes its unmuted members audible.
export function selectDawLanes({ lanes, groups, importedCodeInert = false }, laneIds) {
  const byId = new Map(groups.map((group) => [group.id, group]));
  const anySolo = lanes.some((lane) => lane.solo || lane.synthMix?.solo?.length > 0) || groups.some((group) => group.solo);
  const selected = laneIds && new Set(laneIds);
  return lanes.filter((lane) => {
    const group = byId.get(lane.groupId);
    const laneSolo = lane.solo || lane.synthMix?.solo?.length > 0;
    return (!selected || selected.has(lane.id)) && !lane.muted && !group?.muted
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
  filters.push(`${labels}${[mix(lane.clips.length), ...stripFilters(lane)].join(',')}[out]`);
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
    const busFilters = [mix(bus.inputs.length), ...(bus.group ? stripFilters(bus.group) : [])];
    const mixInput = `[bus${index}]`;
    const stem = `[stem${index}]`;
    mixInputs.push(mixInput);
    if (stems) {
      filters.push(`${bus.inputs.join('')}${busFilters.join(',')},asplit=2${mixInput}[prestem${index}]`);
      filters.push(`[prestem${index}]${trim(range.startSec, range.endSec)},${resetClock}${stem}`);
      outputs.push({ id: bus.id, kind: bus.kind, label: stem });
    } else {
      filters.push(`${bus.inputs.join('')}${busFilters.join(',')}${mixInput}`);
    }
  }
  const end = [mix(mixInputs.length), volume(master.gainDb), ...eqFilters(master.eq)];
  // Oversample before limiting so the ceiling also accounts for inter-sample peaks.
  if (master.limiterTruePeak) end.push('aresample=192000', 'alimiter=limit=0.794328:level=disabled:latency=1', AUDIO_NORM);
  end.push(trim(range.startSec, range.endSec), resetClock);
  filters.push(`${mixInputs.join('')}${end.join(',')}[mix]`);
  return { graph: filters.join(';'), stems: outputs };
}

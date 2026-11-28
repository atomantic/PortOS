/** Plans frame-snapped launch text samples and checks rendered reading holds and safe margins. */

import { VERTICAL_SAFE_ZONES } from './musicVideo/musicVideoVerticalFrame.js';

const STEP_SEC = 0.25;
const MAX_SAMPLES = 480;
const SETTLED_ALPHA = 0.85;
const SAFE_BORDER = 0.05;
const EPSILON = 1e-8;
const verticalZones = Object.values(VERTICAL_SAFE_ZONES);

// Round forward into the scene. At rates like 25 fps, adjacent samples may
// be one frame closer or farther apart; holds use the actual sample times.
export function launchVideoTextSamples(scenes, fps) {
  const sceneFrames = scenes.map(({ startSec, endSec }) => {
    const frames = [];
    const endFrame = Math.ceil(endSec * fps - EPSILON);
    for (let t = startSec; t < endSec - EPSILON; t += STEP_SEC) {
      const frame = Math.ceil(t * fps - EPSILON);
      if (frame < endFrame) frames.push(frame);
    }
    return frames;
  });
  // Fractional scene lengths can introduce extra samples. Thin only repeat
  // visits, so every scene with a rendered frame retains its first sample.
  const extras = sceneFrames.reduce((sum, frames) => sum + Math.max(0, frames.length - 1), 0);
  const keep = MAX_SAMPLES - sceneFrames.filter(frames => frames.length > 0).length;
  let index = 0;
  return sceneFrames.map(frames => frames.filter((_, i) => {
    if (i === 0 || extras <= keep) return true;
    const before = Math.floor(index * keep / extras);
    index += 1;
    return Math.floor(index * keep / extras) > before;
  }).map(frame => frame / fps));
}

const words = text => text.normalize('NFKC').toLowerCase().trim().split(/\s+/u)
  .map(word => word.replace(/^\p{P}+|\p{P}+$/gu, '') || word)
  .filter(Boolean);

function wordCounts(tokens) {
  const counts = new Map();
  for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

const containsWords = (available, required) => [...required].every(([word, count]) => (available.get(word) ?? 0) >= count);

const inside = ({ x0, x1, y0, y1 }, width, height) => x0 >= 0 && y0 >= 0 && x1 <= width && y1 <= height;

export function launchTextCrossesMargin(item, { width, height }) {
  const { x0, x1, y0, y1, alpha } = item;
  if (alpha < SETTLED_ALPHA || x1 <= 0 || y1 <= 0 || x0 >= width || y0 >= height) return false;
  if (x0 < width * SAFE_BORDER || y0 < height * SAFE_BORDER || x1 > width * (1 - SAFE_BORDER) || y1 > height * (1 - SAFE_BORDER)) return true;
  // A composition can use its native portrait dimensions without naming a format.
  return width < height && verticalZones.some(zone =>
    x1 > zone.x && x0 < zone.x + zone.width && y1 > zone.y && y0 < zone.y + zone.height);
}

export function launchTextWordCounts(items, { width, height }) {
  return wordCounts(items.filter(item => item.alpha >= SETTLED_ALPHA && inside(item, width, height)).flatMap(item => words(item.text)));
}

export function launchTextLines(lines) {
  return lines.map(line => ({ ...line, counts: wordCounts(words(line.text)) }));
}

/** A missing sample breaks the run, even when every word appears elsewhere in the scene. */
export function launchTextHoldFindings(scene, lines, samples) {
  const findings = [];
  for (const [index, line] of lines.entries()) {
    let runStart = null;
    let firstVisible = null;
    let longest = 0;
    for (const [i, sample] of samples.entries()) {
      if (!containsWords(sample.counts, line.counts)) {
        runStart = null;
        continue;
      }
      firstVisible ??= sample.atSec;
      runStart ??= sample.atSec;
      const until = samples[i + 1]?.atSec ?? scene.endSec;
      longest = Math.max(longest, until - runStart);
    }
    if (firstVisible === null || longest + EPSILON < line.holdSec - STEP_SEC) {
      findings.push({ kind: 'hold', texts: [line.text], atSec: firstVisible ?? samples[0]?.atSec ?? scene.startSec,
        line: index + 1, visibleSec: longest, holdSec: line.holdSec });
    }
  }
  return findings;
}

export function launchTextFindingLine(lines, texts) {
  for (const counts of texts.map(text => wordCounts(words(text)))) {
    if (!counts.size) continue;
    const index = lines.findIndex(line => containsWords(line.counts, counts));
    if (index !== -1) return index + 1;
  }
  return null;
}

/**
 * `validateLaunchVideoAssets` checks frozen launch composition text, storyboard reading time,
 * duration, and poster position before rendering.
 */

import { extname } from 'node:path';
import { ServerError } from './errorHandler.js';
import { PII_PATTERNS, redactPii } from './piiRedactionPatterns.js';
import { scrubSecretTokens } from './secretText.js';
import { validateRequest } from './validateRequest.js';
import { launchVideoOptionsSchema, launchVideoStoryboardSchema } from './htmlCompositionValidation.js';

// An opening ATX level-two heading, with optional blank lines and closing hashes.
const STYLE_SHEET_OPENING = /^\uFEFF?(?:[ \t]*\r?\n)* {0,3}##[ \t]+Style sheet(?:[ \t]+#+)?[ \t]*(?:\r?\n|$)/u;
const TEXT_TYPES = new Set(['.html', '.css', '.js', '.json', '.svg', '.md', '.txt']);
const fail = message => { throw new ServerError(message, { status: 400, code: 'LAUNCH_VIDEO_INVALID' }); };
const safeName = name => redactPii(scrubSecretTokens(name));
export const launchVideoEvidenceLabel = (index, path) =>
  `storyboard.json scene ${index + 1} evidence ${JSON.stringify(safeName(path))}`;

function requirePrivateTextFree(text, filename) {
  for (const { code, pattern } of PII_PATTERNS) {
    if (pattern.test(text)) fail(`${code} in ${filename}`);
  }
  if (scrubSecretTokens(text) !== text) fail(`secret-token in ${filename}`);
}

/** Check the exact in-memory assets the browser will consume, before any script runs. */
export function validateLaunchVideoAssets(assets, options, { requireStyleSheet = false, strictStoryboard = false } = {}) {
  const { targetDurationSec } = validateRequest(launchVideoOptionsSchema, options);
  const texts = new Map();
  for (const [name, bytes] of assets) {
    const filename = safeName(name);
    if (filename !== name) fail(`Private filename: ${filename}`);
    const type = extname(name).toLowerCase();
    // Font bytes are the sole non-text input. Raster screenshots/video could
    // contain private records that text detectors cannot inspect.
    if (type === '.woff' || type === '.woff2') {
      if (bytes.subarray(0, 4).toString('ascii') !== (type === '.woff' ? 'wOFF' : 'wOF2')) fail(`Invalid font: ${filename}`);
      continue;
    }
    if (!TEXT_TYPES.has(type)) fail(`Unsupported launch-video asset: ${filename}`);
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes) || text.includes('\0')) fail(`Text must be UTF-8: ${filename}`);
    // Evidence labels report the scene of a private path once the JSON is decoded.
    if (name !== '/storyboard.json') requirePrivateTextFree(text, filename);
    texts.set(name, text);
  }
  for (const name of ['/index.html', '/plan.md', '/storyboard.json', '/caption.txt']) {
    if (!texts.get(name)?.trim()) fail(`Missing or empty ${name}`);
  }
  if (requireStyleSheet && !STYLE_SHEET_OPENING.test(texts.get('/plan.md'))) {
    fail('plan.md must include a "## Style sheet" section');
  }
  // JSON.parse's native message can quote private source text. Keep failures bounded.
  const storyboardText = texts.get('/storyboard.json');
  let raw;
  try { raw = JSON.parse(storyboardText); } catch { fail('Invalid JSON in /storyboard.json'); }
  const parsed = launchVideoStoryboardSchema.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path;
    const [root, sceneIndex, name, pathIndex] = field;
    if (root === 'scenes' && name === 'evidence' && typeof pathIndex === 'number') {
      const path = raw.scenes[sceneIndex].evidence[pathIndex];
      if (typeof path === 'string' && path.length <= 300) {
        fail(`${launchVideoEvidenceLabel(sceneIndex, path)}: must be a repo-relative POSIX file path`);
      }
    }
    fail(`Invalid storyboard.json field: ${field.join('.')}`);
  }
  const storyboard = parsed.data;
  let durationSec = 0;
  const scenes = storyboard.scenes.map((scene, index) => {
    const { kind, evidence, lines } = scene;
    if (strictStoryboard && !kind) fail(`storyboard.json scene ${index + 1}: kind is required`);
    if (strictStoryboard && kind === 'ui' && !evidence?.length) fail(`storyboard.json scene ${index + 1}: UI scenes require evidence`);
    for (const path of evidence ?? []) {
      // JSON escapes can hide private characters from the original text scan.
      if (safeName(path) !== path) fail(`${launchVideoEvidenceLabel(index, path)}: private paths cannot be cited`);
    }
    const startSec = durationSec;
    durationSec += scene.durationSec;
    return { startSec, endSec: durationSec, lines, kind, evidence };
  });
  requirePrivateTextFree(storyboardText, '/storyboard.json');
  const last = storyboard.scenes.at(-1);
  if (strictStoryboard && (last.kind !== 'brand' || last.durationSec < 1.5)) {
    fail(`storyboard.json scene ${scenes.length}: the final scene must be brand and last at least 1.5s`);
  }
  if (durationSec < 15 || durationSec > 120 || Math.abs(durationSec - targetDurationSec) > 2) {
    fail('storyboard.json scene durations must total 15–120s and match targetDurationSec within 2s');
  }
  if (storyboard.posterSec >= durationSec) fail('storyboard.json posterSec must be inside the video');
  storyboard.scenes.forEach((scene, sceneIndex) => scene.lines.forEach((line, lineIndex) => {
    const label = `storyboard.json scene ${sceneIndex + 1} line ${lineIndex + 1}`;
    const words = line.text.split(/\s+/u).length;
    if (line.wordCount !== words) fail(`${label}: wordCount must match the text`);
    if (line.holdSec < Math.max(0.8, 0.3 * words) || line.holdSec > scene.durationSec) {
      fail(`${label}: holdSec must allow reading time and fit inside its scene`);
    }
  }));
  const boundaries = scenes.map(scene => scene.endSec).filter(endSec => endSec < durationSec);
  return { durationSec, posterSec: storyboard.posterSec, scenes, boundaries };
}

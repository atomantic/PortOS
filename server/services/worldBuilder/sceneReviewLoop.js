/**
 * The loop the scene's data agents share (#25621 Assembler, #25622 Animator, #25623 Director):
 * an agent answers data for world.json, which is saved only when it passes
 * its checks and only onto the revision it was made from; the saved result is
 * rendered as contact sheets (each item's start, middle and end stills, side by
 * side) and a reviewer looks at them; blocker or major findings send it back,
 * with the sheets when the agent can see pictures.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ASSEMBLE_ATTEMPTS, MAX_REVIEW_ROUNDS } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { readWorldScene } from './sceneAssembly.js';
import { renderSceneStills } from './sceneRenders.js';

// Items reviewed per round, each one sheet of three moments (the film keeps 24 stills per shot).
export const MAX_REVIEW_SHEETS = 8;
// How far before an item's end its last moment is taken, so it falls inside the item's shot.
const END_LEAD_SECONDS = 0.05;
const MOMENT_NAMES = ['start', 'middle', 'end'];
const SHEET_TILE_HEIGHT = 360;
const SHEET_GAP = 8;

/** A moment as it is asked for, to the millisecond. */
export const momentTime = (seconds) => Math.round(seconds * 1000) / 1000;

/** The start, middle and end moments of a span, in song seconds. */
export const spanMoments = (start, end) => [start, (start + end) / 2, Math.max(start, end - END_LEAD_SECONDS)].map(momentTime);

/** All of `list`, or `max` of it spread evenly from the first to the last. */
export function spreadSample(list, max = MAX_REVIEW_SHEETS) {
  if (list.length <= max) return list;
  return Array.from({ length: max }, (_, i) => list[Math.round((i * (list.length - 1)) / (max - 1))]);
}

/** Tile stills into `file`, those of each of `rows` side by side. */
export async function writeSheet(rows, file) {
  const { default: sharp } = await import('sharp');
  const tiles = [];
  let width = 0;
  for (const [row, paths] of rows.entries()) {
    let left = 0;
    for (const path of paths) {
      const { data, info } = await sharp(path).resize({ height: SHEET_TILE_HEIGHT }).png().toBuffer({ resolveWithObject: true });
      tiles.push({ input: data, left, top: row * (SHEET_TILE_HEIGHT + SHEET_GAP) });
      left += info.width + SHEET_GAP;
    }
    width = Math.max(width, left - SHEET_GAP);
  }
  const height = rows.length * (SHEET_TILE_HEIGHT + SHEET_GAP) - SHEET_GAP;
  await sharp({ create: { width, height, channels: 3, background: '#000000' } }).composite(tiles).png().toFile(file);
}

/**
 * Render the start, middle and end of each item `{ name, file, start, end, label }` and tile them
 * into one contact sheet per item in `dir`: `[{ label, path }]`. A moment that did not render fails
 * the run, so no sheet is ever short of one.
 */
export async function renderMomentSheets(filmId, owner, signal, items, dir) {
  const times = [...new Set(items.flatMap((item) => spanMoments(item.start, item.end)))];
  const stills = new Map((await renderSceneStills(filmId, owner, signal, times)).map((still) => [still.time, still]));
  const sheets = [];
  for (const item of items) {
    const moments = spanMoments(item.start, item.end);
    const missing = moments.flatMap((t, i) => (stills.has(t) ? [] : [`${MOMENT_NAMES[i]} (${t} s)`]));
    if (missing.length) throw new Error(`${item.name}'s contact sheet is missing its ${missing.join(' and ')}: no still rendered there.`);
    const shown = moments.map((t) => stills.get(t));
    const path = join(dir, item.file);
    await writeSheet([shown.map((still) => still.absolute)], path);
    sheets.push({ label: item.label, path });
  }
  return sheets;
}

const blocking = (findings) => findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');

/**
 * Run the loop. `prompt(current, { findings, reviewFindings, sheets })` is the agent's prompt and `ask(prompt, screenshots)`
 * its parsed answer: an agent that can see (`context.sees`) is shown the context's images and then `sheets`, the last
 * round's. `save(answer, { signal, expectedRevision })` returns `{ saved, changed, findings, revision }`;
 * `reviewItems(current)` the items to sheet `{ items, total }`; `reviewPrompt(current, items, sheets)` the
 * reviewer's prompt and `review(prompt, screenshots)` its verdict, on the `references` it is given to compare with and
 * then the sheets; `coverage(items, total)` what a review records of what it saw.
 *
 * A review counts only for what its sheets show: when world.json changes while they render or are
 * reviewed, the run stops.
 */
export async function runSceneReviewLoop({
  projectId, context, references = [], signal, record, ask, review, prompt, save, reviewItems, reviewPrompt, coverage, render = renderMomentSheets,
}) {
  const attempts = [];
  const reviews = [];
  let reviewFindings = [];
  let shown = [];
  let saved = false;
  let seen = null;
  let current = context;
  const dir = await mkdtemp(join(tmpdir(), 'portos-scene-sheets-'));
  try {
    for (let round = 0; round <= MAX_REVIEW_ROUNDS; round += 1) {
      let findings = [];
      let savedRevision = null;
      for (let attempt = 1; attempt <= MAX_ASSEMBLE_ATTEMPTS && !savedRevision; attempt += 1) {
        signal.throwIfAborted();
        const answer = await ask(prompt(current, { findings, reviewFindings, sheets: shown }), [...context.images, ...shown].map((image) => image.path));
        signal.throwIfAborted();
        // Saved only onto the world.json the answer was made from: an edit made meanwhile is never replaced.
        const result = await save(answer, { signal, expectedRevision: current.revision });
        attempts.push({ round, attempt, saved: result.saved, changed: result.changed, notes: answer.notes || '', findings: result.findings });
        await record({ attempts });
        if (result.saved) savedRevision = result.revision;
        // The scene changed under the answer: ask again from it as it is now, with nothing to fix in it yet.
        else findings = result.changed ? [] : result.findings.filter((f) => f.severity === 'error');
        current = { ...context, ...(await readWorldScene(projectId)) };
      }
      if (!savedRevision) {
        if (saved) break;
        throw new Error(findings.length
          ? `Every try failed the checks: ${findings.map((f) => f.message).join(' ')}`.slice(0, 1500)
          : 'The scene kept changing during the work. Start again when nothing else changes it.');
      }
      saved = true;
      const unchanged = () => {
        if (current.revision !== savedRevision) {
          throw new Error('The scene changed while its pictures were made or checked, so the check would not match it. Start again.');
        }
      };
      unchanged();
      const { items, total } = reviewItems(current);
      // Such as when the brief was to take all the action out.
      if (!items.length) break;
      signal.throwIfAborted();
      const sheets = await render(context.project.scene.filmId, context.owner, signal, items, dir);
      if (!sheets.length) throw new Error('The scene rendered no pictures to check.');
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      const verdict = await review(reviewPrompt(current, items, sheets), [...references, ...sheets].map((image) => image.path));
      signal.throwIfAborted();
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      // What the verdict saw: a pass on a sample is a pass on those items, not the whole list.
      seen = coverage(items, total);
      reviews.push({ round, verdict: verdict.verdict, findings: verdict.findings, ...seen });
      await record({ reviews });
      reviewFindings = blocking(verdict.findings);
      if (!reviewFindings.length) break;
      if (context.sees) shown = sheets;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const last = reviews.at(-1);
  return { attempts, reviews, verdict: last?.verdict ?? null, findings: last?.findings ?? [], coverage: seen };
}

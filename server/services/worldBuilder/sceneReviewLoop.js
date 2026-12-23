/**
 * The loop the scene's data agents share (#25622 Animator, #25623 Director):
 * an agent answers data for world.json, which is saved only when it passes
 * its checks and only onto the revision it was made from; the saved result is
 * rendered as contact sheets (each item's start, middle and end stills, side by
 * side) and a reviewer looks at them; blocker or major findings send it back.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_ASSEMBLE_ATTEMPTS, MAX_REVIEW_ROUNDS } from '../../lib/worldBuilder/worldBuilderRuns.js';
import { readWorldScene } from './sceneAssembly.js';
import { renderSceneStills } from './sceneAssembler.js';

// Items reviewed per round, each one sheet of three moments (the film keeps 24 stills per shot).
export const MAX_REVIEW_SHEETS = 8;
// How far before an item's end its last moment is taken, so it falls inside the item's shot.
const END_LEAD_SECONDS = 0.05;
const MOMENT_NAMES = ['start', 'middle', 'end'];
const SHEET_TILE_HEIGHT = 360;
const SHEET_GAP = 8;

/** The start, middle and end moments of a span, in song seconds. */
export function spanMoments(start, end) {
  const last = Math.max(start, end - END_LEAD_SECONDS);
  return [start, (start + end) / 2, last].map((t) => Math.round(t * 1000) / 1000);
}

/** All of `list`, or `max` of it spread evenly from the first to the last. */
export function spreadSample(list, max = MAX_REVIEW_SHEETS) {
  if (list.length <= max) return list;
  return Array.from({ length: max }, (_, i) => list[Math.round((i * (list.length - 1)) / (max - 1))]);
}

/** Tile stills side by side into `file`. */
async function writeSheet(paths, file) {
  const { default: sharp } = await import('sharp');
  const tiles = [];
  for (const path of paths) {
    const { data, info } = await sharp(path).resize({ height: SHEET_TILE_HEIGHT }).png().toBuffer({ resolveWithObject: true });
    tiles.push({ data, width: info.width });
  }
  const width = tiles.reduce((sum, tile) => sum + tile.width, 0) + SHEET_GAP * (tiles.length - 1);
  let left = 0;
  const composite = tiles.map((tile) => {
    const placed = { input: tile.data, left, top: 0 };
    left += tile.width + SHEET_GAP;
    return placed;
  });
  await sharp({ create: { width, height: SHEET_TILE_HEIGHT, channels: 3, background: '#000000' } }).composite(composite).png().toFile(file);
}

/**
 * Render the start, middle and end of each item `{ name, file, start, end, label(cameras) }` and tile them
 * into one contact sheet per item in `dir`: `[{ item, label, path }]`. A moment that did not render fails
 * the run, so no sheet is ever short of one.
 */
export async function renderMomentSheets(filmId, owner, signal, items, dir) {
  const times = [...new Set(items.flatMap((item) => spanMoments(item.start, item.end)))];
  const stills = new Map((await renderSceneStills(filmId, owner, signal, { times })).map((still) => [still.time, still]));
  const sheets = [];
  for (const item of items) {
    const moments = spanMoments(item.start, item.end);
    const missing = moments.flatMap((t, i) => (stills.has(t) ? [] : [`${MOMENT_NAMES[i]} (${t} s)`]));
    if (missing.length) throw new Error(`${item.name}'s contact sheet is missing its ${missing.join(' and ')}: no still rendered there.`);
    const shown = moments.map((t) => stills.get(t));
    const path = join(dir, item.file);
    await writeSheet(shown.map((still) => still.absolute), path);
    sheets.push({ item, label: item.label([...new Set(shown.map((still) => still.label))].join(' and ')), path });
  }
  return sheets;
}

const blocking = (findings) => findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');

/**
 * Run the loop. `prompt(current, { findings, reviewFindings })` is the agent's prompt; `ask(prompt)` its
 * parsed answer; `save(answer, { signal, expectedRevision })` returns `{ saved, changed, findings, revision }`;
 * `reviewItems(current)` the items to sheet `{ items, total }`; `reviewPrompt(current, sheets)` the
 * reviewer's prompt and `review(prompt, screenshots)` its verdict; `coverage(sheets, total)` what a review
 * records of what it saw. `words` name the agent (`agent`), what it makes (`things`) and its action (`verb`).
 *
 * A review counts only for what its sheets show: when world.json changes while they render or are
 * reviewed, the run stops.
 */
export async function runSceneReviewLoop({
  projectId, context, signal, record, ask, review, prompt, save, reviewItems, reviewPrompt, coverage, words, render = renderMomentSheets,
}) {
  const attempts = [];
  const reviews = [];
  let reviewFindings = [];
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
        const answer = await ask(prompt(current, { findings, reviewFindings }));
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
          ? `The ${words.agent}'s ${words.things} kept failing the checks: ${findings.map((f) => f.message).join(' ')}`.slice(0, 1500)
          : `The scene kept changing while the ${words.agent} worked. ${words.verb} again once it is settled.`);
      }
      saved = true;
      const unchanged = () => {
        if (current.revision !== savedRevision) {
          throw new Error(`The scene changed while its ${words.things} were rendered or reviewed, so the review would not match them. ${words.verb} again.`);
        }
      };
      unchanged();
      const { items, total } = reviewItems(current);
      signal.throwIfAborted();
      const sheets = await render(context.project.scene.filmId, context.owner, signal, items, dir);
      if (!sheets.length) throw new Error(`The ${words.things} rendered no contact sheets to review.`);
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      const verdict = await review(reviewPrompt(current, sheets), sheets.map((sheet) => sheet.path));
      signal.throwIfAborted();
      current = { ...context, ...(await readWorldScene(projectId)) };
      unchanged();
      // What the verdict saw: a pass on a sample is a pass on those items, not the whole list.
      seen = coverage(sheets, total);
      reviews.push({ round, verdict: verdict.verdict, findings: verdict.findings, ...seen });
      await record({ reviews });
      reviewFindings = blocking(verdict.findings);
      if (!reviewFindings.length) break;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const last = reviews.at(-1);
  return { attempts, reviews, verdict: last?.verdict ?? null, findings: last?.findings ?? [], coverage: seen };
}

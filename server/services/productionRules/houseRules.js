/** Adds the owner's enabled house rules to one render's prompt, as one labelled addition after the owner's own text. */
import { HOUSE_RULES_ADDITION_ID, enabledRules, houseRulesOff, leavesOutSpeech } from '../../lib/productionRules/houseRules.js';
import { promptAddition } from '../../lib/modelInput.js';
import { isPerformanceScene } from '../../lib/musicVideo/musicVideoShotTiming.js';

/**
 * `params` with the rules for `kind` (`'still'` or `'clip'`) joined to its prompt, or unchanged when none apply.
 * `project` is the store's key, such as `music-video:<id>`. `off` is one render's own switch.
 * A rule already written into the prompt (or that came back with a remixed one) is not repeated.
 * `speaks()` tells whether somebody sings or speaks in the shot; it is only asked when a rule depends on it.
 */
export async function withHouseRules(params, { kind, project, off = false, speaks }) {
  if (off || !params.prompt) return params;
  // Loaded here so the many callers that render something else do not carry the store.
  const { loadProductionRules } = await import('./store.js');
  const data = await loadProductionRules();
  if (houseRulesOff(data, project)) return params;
  let rules = enabledRules(data, kind).filter((rule) => !params.prompt.includes(rule.text));
  if (rules.some(leavesOutSpeech) && await speaks()) rules = rules.filter((rule) => !leavesOutSpeech(rule));
  const addition = promptAddition(HOUSE_RULES_ADDITION_ID, 'House rules', rules.map((rule) => rule.text).join('\n'));
  if (!addition) return params;
  return { ...params, prompt: `${params.prompt}\n\n${addition.text}`, promptAdditions: [...(params.promptAdditions ?? []), addition] };
}

/** `withHouseRules` for a Music Video shot. A performance shot may show a singer, also where the song only drives the motion. */
export const withMusicVideoHouseRules = (params, { kind, projectId, scene, off }) => withHouseRules(params, {
  kind, off, project: `music-video:${projectId}`, speaks: async () => isPerformanceScene(scene),
});

async function filmShotSpeaks({ workId, draftId, shotId }) {
  const [{ readFile }, { filmScript }, { wrDraftPath }] = await Promise.all([
    import('node:fs/promises'), import('../../lib/film/filmScript.js'), import('../writersRoom/_shared.js'),
  ]);
  // A film deleted since still renders, as an ordinary request.
  const body = await readFile(wrDraftPath(workId, draftId), 'utf-8').catch((err) => { if (err.code !== 'ENOENT') throw err; return ''; });
  const shot = filmScript(body).scenes.find((entry) => entry.sceneId === shotId);
  return Boolean(shot?.dialogue.length);
}

/** `withHouseRules` for a render tagged `filmShot`. */
export const withFilmHouseRules = (params, { kind, filmShot }) => withHouseRules(params, {
  kind, off: filmShot.houseRules === false, project: `film:${filmShot.workId}`, speaks: () => filmShotSpeaks(filmShot),
});

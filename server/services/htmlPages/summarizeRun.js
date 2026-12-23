/**
 * Lightweight projection of an HTML Pages bench run for list responses and the
 * `html_page_runs.summary` column. Drops generated HTML, plans, and prompts
 * while keeping precomputed `musicChoice` metadata, and is idempotent when
 * called on an already-summarized run that lacks `html`.
 */

import { htmlStoryMusicChoice } from '../../lib/htmlStoryBench.js';

export const summarizeRun = ({ prompts, planPrompts, ...run }) => ({
  ...run,
  pages: (run.pages || []).map(({ html, plan, planPrompt, prompt, ...page }) => {
    const musicChoice = html !== undefined ? htmlStoryMusicChoice(html) : page.musicChoice;
    if (musicChoice) return { ...page, musicChoice };
    const { musicChoice: _dropped, ...rest } = page;
    return rest;
  }),
});

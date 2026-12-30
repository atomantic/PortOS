/** Mandatory server-only screening of selected full Stitch implementation plans. */
import { createHash } from 'node:crypto';

const source = 'stitch-recommendation';
const key = value => `${value.workspaceId}/${value.insightId}/${value.itemId}`;

async function configuredLimit() {
  const [{ readSettingsStrict }, { resolveUntrustedContentPolicy }] = await Promise.all([import('../settings.js'), import('../../lib/untrustedContent.js')]);
  const state = await readSettingsStrict();
  if (state.corrupt) return null;
  return resolveUntrustedContentPolicy(state.settings.untrustedContent, source, { classifierMode: 'required' })?.maxInputChars ?? null;
}

/** Screen every exact selected plan, before any Start or receipt. Keep complete
 * plans in memory only, batch within the configured guard limit (the guard
 * itself chunks for classifier context), and refuse missing/mismatched bytes
 * or any unavailable/withheld verdict. Nothing from the full plan is returned
 * to the evaluator, persisted, or included in error messages. */
export async function screenSelectedStitchPlans(selected, fullSpecs, { screen, getLimit = configuredLimit } = {}) {
  if (!selected.length) return true;
  const byKey = new Map();
  for (const spec of fullSpecs) {
    const identity = key(spec);
    if (typeof spec.specMarkdown !== 'string' || !spec.specMarkdown.trim()) return false;
    const previous = byKey.get(identity);
    if (previous !== undefined && previous !== spec.specMarkdown) return false;
    byKey.set(identity, spec.specMarkdown);
  }
  const blocks = [];
  for (const item of selected) {
    const spec = byKey.get(key(item));
    if (!spec || createHash('sha256').update(spec, 'utf8').digest('hex') !== item.specSha256) return false;
    blocks.push(`Selected Stitch assessment: ${key(item)}\nComplete implementation plan:\n${spec}`);
  }
  const limit = await getLimit();
  if (!Number.isSafeInteger(limit) || limit <= 0 || blocks.some(block => block.length > limit)) return false;
  const screenContent = screen || (await import('../untrustedContent.js')).screenUntrustedContent;
  let batch = '';
  const pass = async content => {
    const verdict = await screenContent({ content, source, policy: { classifierMode: 'required' } });
    return verdict?.ok === true && verdict.safe === true;
  };
  for (const block of blocks) {
    if (batch && batch.length + block.length + 2 > limit) {
      if (!await pass(batch)) return false;
      batch = '';
    }
    batch = batch ? `${batch}\n\n${block}` : block;
  }
  return await pass(batch);
}

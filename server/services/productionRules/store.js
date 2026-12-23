/**
 * The owner's house rules: the list, the videos that render without it and the dismissed suggestions.
 *
 * Storage: `file-primary` in `data/digital-twin/production-rules.json`. A few dozen
 * short lines that belong to the person and not to a project, read whole on each
 * render. They sync between the owner's machines with the rest of the digital twin
 * (digital-twin-sync.js). They are not part of the taste memory: that says what the
 * owner likes, a model may rewrite or retire its entries, and it is capped and
 * published into AESTHETICS.md. A rule is an order to a renderer, so only the owner
 * or an agent acting for them changes one, and each has a switch and a target.
 */
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { PATHS, createCachedStore } from '../../lib/fileUtils.js';
import { emptyProductionRules, liveRules, mergeProductionRules } from '../../lib/productionRules/houseRules.js';
import { v4 as uuidv4 } from '../../lib/uuid.js';
import { digitalTwinEvents } from '../digitalTwin/digitalTwinEvents.js';

const store = createCachedStore(join(PATHS.digitalTwin, 'production-rules.json'), emptyProductionRules(), { context: 'productionRules', mode: 0o600, dirMode: 0o700 });

export const loadProductionRules = store.load;
export const withLiveRestore = store.withLiveRestore;

const changed = () => digitalTwinEvents.emit('production-rules:changed');
const missing = () => new ServerError('That house rule no longer exists', { status: 404, code: 'NOT_FOUND' });

export async function createProductionRule({ text, appliesTo, tags, enabled, source }) {
  const now = new Date().toISOString();
  const rule = { id: uuidv4(), text, appliesTo, tags, enabled, source, createdAt: now, updatedAt: now };
  await store.mutate((data) => { data.rules.push(rule); });
  changed();
  return rule;
}

async function writeRule(id, patch) {
  let written = null;
  await store.mutate((data) => {
    const rule = liveRules(data).find((entry) => entry.id === id);
    if (!rule) throw missing();
    written = Object.assign(rule, patch, { updatedAt: new Date().toISOString() });
  });
  changed();
  return written;
}

export const updateProductionRule = (id, patch) => writeRule(id, patch);
/** The deleted rule stays as a marker, so another machine does not bring it back. */
export const deleteProductionRule = (id) => writeRule(id, { enabled: false, deletedAt: new Date().toISOString() });

/** Render one Music Video or Film without house rules, or with them again. */
export async function setProjectHouseRules(project, off) {
  await store.mutate((data) => { data.projects[project] = { off, updatedAt: new Date().toISOString() }; });
  changed();
}

/** Stop suggesting a rule for this reason. */
export async function dismissRuleSuggestion(reason) {
  await store.mutate((data) => { data.dismissed[reason] = new Date().toISOString(); });
  changed();
}

/** Peer sync: merge another machine's snapshot. Resolves whether anything changed. */
export async function applyProductionRulesMerge(remote) {
  let applied = false;
  await store.mutate((data) => {
    const result = mergeProductionRules(data, remote);
    applied = result.changed;
    return result.merged;
  });
  if (applied) changed();
  return applied;
}

/**
 * Features PortOS has removed whose data an upgrade leaves in place for the user to clean up.
 *
 * Removing a feature never deletes what it stored. An upgrade drops only the settings keys
 * that the strict settings schemas would refuse; the feature's `data/` directories and
 * PostgreSQL tables stay until the user deletes them from Data Manager → Retired feature data
 * (`services/retiredFeatureData.js`). The full-restore reset plan reads `RETIRED_TABLES` so a
 * table that lingers here, or comes back from an older snapshot, is a known object rather than
 * an unexpected one.
 *
 * A `dataDirs` entry can also name one file inside a directory that is still in use.
 * Tables are listed children first. Nothing outside a feature's own tables may reference them.
 */

export const RETIRED_FEATURES = Object.freeze([
  Object.freeze({
    id: 'social-agents',
    label: 'Social Agents (Moltbook, Moltworld)',
    retiredIn: 'v3.0.0',
    description: 'Agent personalities, platform account credentials, automation schedules, drafts, activity and published-content history.',
    dataDirs: Object.freeze(['agents']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'beeper',
    label: 'Beeper',
    retiredIn: 'v3.0.0',
    description: 'Mirrored conversations, messages, participants and attachments, the encrypted access token, outbox drafts and Tribe identity links made from Beeper participants.',
    dataDirs: Object.freeze(['beeper']),
    tables: Object.freeze([
      'beeper_outbox', 'beeper_reconcile_cursors', 'beeper_sync_cursors', 'beeper_attachments',
      'beeper_participants', 'beeper_messages', 'beeper_conversations', 'beeper_credentials',
      'beeper_accounts', 'tribe_identities',
    ]),
  }),
  Object.freeze({
    id: 'walzer',
    label: 'Walzer music engine',
    retiredIn: 'v4.0.0',
    description: 'Sound samples downloaded for the Walzer code music language. Songs saved from it stay on their tracks and open in PortOS Synth.',
    dataDirs: Object.freeze(['cache/walzer-samples']),
    tables: Object.freeze([]),
  }),
  // The Daily Driver card's first-visit and handled-today flags. Its one file sits at the
  // top of data/, so it is listed among the data paths (removed with the same rm).
  Object.freeze({
    id: 'daily-driver',
    label: 'Daily Driver',
    retiredIn: 'v10.0.0',
    description: 'The first-visit and handled-today flags behind the removed Daily Driver dashboard card.',
    dataDirs: Object.freeze(['daily-driver.json']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'openclaw',
    label: 'OpenClaw',
    retiredIn: 'v7.0.0',
    description: 'The OpenClaw runtime address, auth token and default session settings.',
    dataDirs: Object.freeze(['openclaw']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'taste-themes',
    label: 'Taste & Identity themes',
    retiredIn: 'v10.0.0',
    description: 'Themes that a model wrote from your taste section summaries. What you like and avoid, on the Taste tab, replaces them.',
    dataDirs: Object.freeze(['insights/themes.json']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'twin-feedback',
    label: 'Digital Twin "sounds like me" ratings',
    retiredIn: 'v10.0.0',
    description: 'Ratings on test responses, taste summaries and document weights from the feedback loop, with the excerpts they saved. Ratings no longer change the twin.',
    dataDirs: Object.freeze(['digital-twin/feedback.json']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'brain-digests',
    label: 'Brain digests and weekly reviews',
    retiredIn: 'v10.0.0',
    description: 'The daily digests and weekly reviews a model wrote from your Brain, one per line as plain text. The Brain now asks one question a day instead.',
    dataDirs: Object.freeze(['brain/digests.jsonl', 'brain/reviews.jsonl']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'layered-intelligence',
    label: 'Layered Intelligence',
    retiredIn: 'v10.0.0',
    description: 'The history of improvement proposals it filed and what became of each one. The issues stay in your tracker.',
    dataDirs: Object.freeze(['cos/li-outcomes']),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'agent-rating-requests',
    label: 'Agent run rating requests',
    retiredIn: 'v10.0.0',
    description: 'The list of finished agent runs that were waiting for a rating. Ratings you gave stay on their runs.',
    dataDirs: Object.freeze([]),
    tables: Object.freeze(['cos_pending_agent_feedback']),
  }),
  Object.freeze({
    id: 'agent-skills',
    label: 'Agent Skills library',
    retiredIn: 'v10.0.0',
    description: 'Procedural skills (SKILL.md directories) written by you or the Persistent Mind, with their usage record, archive and change history.',
    dataDirs: Object.freeze(['skills']),
    tables: Object.freeze([]),
  }),
  // The two prompt files exist only where the user edited a removed job's prompt on disk.
  Object.freeze({
    id: 'daily-briefing',
    label: 'Daily Briefing',
    retiredIn: 'v10.0.0',
    description: 'Saved briefings, your edited prompt files for the Daily Briefing and Brain Review jobs, and the Claude Code release list the briefing read. The notification center shows alerts and action items instead.',
    dataDirs: Object.freeze([
      'cos/reports', 'prompts/skills/jobs/daily-briefing.md', 'prompts/skills/jobs/brain-review.md', 'claude-changelog.json',
    ]),
    tables: Object.freeze([]),
  }),
  // The markdown job-skill overrides. Their text now lives on the jobs (#25790); the files stay until the user deletes them.
  Object.freeze({
    id: 'job-skill-files',
    label: 'Job skill prompt files',
    retiredIn: 'v10.0.0',
    description: 'The markdown prompt overrides the Job Skills editor saved for built-in jobs. Each edited file was copied into its job\'s prompt at upgrade, and the prompt it replaced was saved beside it, so the files are only a record.',
    dataDirs: Object.freeze(['prompts/skills/jobs']),
    tables: Object.freeze([]),
  }),
  // Not listed: cos/quota-burn-inflight.json, which the universe bible handlers still use
  // (services/scheduledHandlers/universeInFlight.js).
  Object.freeze({
    id: 'quota-burn',
    label: 'Quota Burn',
    retiredIn: 'v10.0.0',
    description: 'The saved plan, run history and quota records of the removed Quota Burn page. Quality audit batch on the Schedule page and each app\'s Quality tab run audits. The claim-issue task does issue work.',
    dataDirs: Object.freeze([
      'cos/quota-burn.json', 'cos/quota-burn-runs.json', 'cos/quota-burn-pending.json',
      'cos/quota-burn-dispatches.json', 'cos/quota-burn-completions.json', 'cos/quota-burn-denials.json',
      'cos/quota-burn.pre-305.json', 'cos/quota-burn.pre-359.json',
    ]),
    tables: Object.freeze([]),
  }),
  Object.freeze({
    id: 'weekly-digest',
    label: 'Weekly Digest',
    retiredIn: 'v11.0.0',
    description: 'Saved weekly Chief of Staff task summaries generated from past agent runs.',
    dataDirs: Object.freeze(['cos/digests']),
    tables: Object.freeze([]),
  }),
]);

export const RETIRED_FEATURE_IDS = Object.freeze(RETIRED_FEATURES.map(({ id }) => id));
export const RETIRED_TABLES = Object.freeze(RETIRED_FEATURES.flatMap(({ tables }) => tables));

export const getRetiredFeature = (id) => RETIRED_FEATURES.find((feature) => feature.id === id) ?? null;

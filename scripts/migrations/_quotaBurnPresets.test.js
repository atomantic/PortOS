import { describe, expect, it } from 'vitest';
import {
  AUDIT_CONTRACT_HEADING,
  QUOTA_BURN_PROMPT_PRESETS,
  matchStoredAuditPreset,
  upgradeStoredAuditPrompt,
} from './_quotaBurnPresets.js';
import { AUDIT_TASK_TYPES } from '../../server/lib/auditCatalog.js';
import { AUDIT_TASK_TYPE_BY_PRESET_ID } from './_quotaBurnLegacySteps.js';

describe('QUOTA_BURN_PROMPT_PRESETS', () => {
  // "One problem per issue" without the exception kept filing every light finding
  // as its own claim-to-merge cycle (#16569).
  it('lets one-problem-per-issue presets batch light same-area findings', () => {
    const strict = QUOTA_BURN_PROMPT_PRESETS.filter((preset) => preset.params.prompt.includes('One problem per'));
    expect(strict.length).toBeGreaterThan(0);
    for (const preset of strict) {
      expect(preset.params.prompt).toContain('never a bundle, except the light-findings checklist issue above');
      expect(preset.params.prompt).toContain('Batch light findings:');
    }
  });

  it('keeps the security preset mission recognizable while adding trust-boundary assessment to its contract', () => {
    const preset = QUOTA_BURN_PROMPT_PRESETS.find(({ id }) => id === 'security-audit');
    const prompt = preset.params.prompt;
    const contract = prompt.slice(prompt.indexOf(AUDIT_CONTRACT_HEADING));
    expect(contract).toContain('attacker control');
    expect(contract).toContain('reachable sink and unauthorized impact');
    expect(contract).toContain('compromised dev dependencies');
    expect(contract).toContain('CSRF');
    expect(contract).toContain('only on covered paths');
    // A previously saved, untouched mission remains eligible for the old conversion.
    const oldContract = contract.replace(/\nUse the target's risk model[\s\S]*?do not re-file unchanged ones\.\n/, '\n');
    expect(matchStoredAuditPreset(prompt.slice(0, prompt.indexOf(AUDIT_CONTRACT_HEADING)) + oldContract)).toBe(preset);
  });

  it('configures audit presets to read the app checkout in place and land nothing', () => {
    // These prompts read code and file issues — they write no file, so they need
    // no branch and no isolation. Asserted together because the combination is
    // the safety property, not any one flag: `useWorktree: true` +
    // `openPR: false` is the AUTO-MERGE posture (the agent's branch is merged
    // onto the app's default branch on success, unreviewed), so "isolating an
    // audit for safety" would actually hand it a way to land code.
    // `noCodeOutput` is what strips every commit/push/PR instruction from the
    // prompt — including the one that would otherwise tell a no-worktree task to
    // `/do:push` to the branch it is standing on.
    for (const preset of QUOTA_BURN_PROMPT_PRESETS) {
      expect(preset.params.useWorktree).toBe(false);
      expect(preset.params.noCodeOutput).toBe(true);
      expect(preset.params.openPR).toBe(false);
      expect(preset.params.simplify).toBe(false);
      expect(preset.params.discardWorktree).toBeUndefined();
    }
  });

  it('tells the agent to keep secrets and scratch files out of what it publishes', () => {
    for (const preset of QUOTA_BURN_PROMPT_PRESETS) {
      const prompt = preset.params.prompt;
      // An issue is world-readable the moment it is filed, and "quote the
      // evidence" plus "find committed secrets" is exactly how one gets
      // republished to a public repo by an unattended agent.
      expect(prompt).toMatch(/Redact before you publish/);
      // An untracked scratch file makes the run's worktree undeletable, so the
      // burn strands one full checkout per window.
      expect(prompt).toMatch(/mktemp/);
      // It runs in the user's live checkout, so "leave the tree as you found it"
      // is about their working copy, not a throwaway one.
      expect(prompt).toMatch(/live checkout/);
      expect(prompt).toMatch(/same branch it started on/);
    }
  });

  it('tells the agent to file issues, cap its output, and not change code', () => {
    for (const preset of QUOTA_BURN_PROMPT_PRESETS) {
      const prompt = preset.params.prompt;
      expect(prompt).toMatch(/gh issue create/);
      expect(prompt).toMatch(/gh issue list/);
      expect(prompt.toLowerCase()).toMatch(/no commits, no branches, no pull requests/);
      expect(prompt).toMatch(/Cap yourself at 5 issues/);
    }
  });

  it('requires both dispatch axes on every issue an audit files', () => {
    // The optional form of this guidance ("omit an axis rather than guessing")
    // is right for producers filing from thin evidence and wrong here: an audit
    // that traced the failure and chose the fix already knows how the work
    // should run, and omitting the axes strands the issue with no routing —
    // which is what shipped a whole backlog of unlabeled audit issues.
    for (const preset of QUOTA_BURN_PROMPT_PRESETS) {
      const prompt = preset.params.prompt;
      expect(prompt).toContain('REQUIRED on every issue you file');
      expect(prompt).toContain('model:light|medium|heavy');
      expect(prompt).toContain('effort:low|medium|high|xhigh|max');
      expect(prompt).not.toContain('Omit an axis rather than guessing');
      expect(prompt).toContain('one `--label` flag per label');
      expect(prompt).toContain('Only if the create call rejects a label as not found');
      expect(prompt).toContain('Do not relabel an existing issue');
      expect(prompt).toContain('good first issue');
      expect(prompt).toContain('help wanted');
      expect(prompt).toContain('Issue-quality gate');
      expect(prompt).toContain('current refactors that pay off now are valid');
    }
  });

  it('spends the window on research and demands a traced trigger and a decided fix', () => {
    for (const preset of QUOTA_BURN_PROMPT_PRESETS) {
      const prompt = preset.params.prompt;
      expect(prompt).toContain('Most of this window belongs to RESEARCH');
      expect(prompt).toContain('Research each candidate before you judge it');
      expect(prompt).toContain('Prove the trigger');
      expect(prompt).toContain('Decide the fix before you file it');
      expect(prompt).toContain('the tests to add or change');
    }
  });

});

describe('upgradeStoredAuditPrompt', () => {
  const preset = QUOTA_BURN_PROMPT_PRESETS[0];
  const current = preset.params.prompt;
  const mission = current.slice(0, current.indexOf(AUDIT_CONTRACT_HEADING));

  it('refreshes a stale shipped contract while keeping the mission', () => {
    const stale = `${mission}${AUDIT_CONTRACT_HEADING}
1. **Pick a bounded slice and say so first.** Audit one area.
2. \`gh issue create --title "..."\`. Suggested labels: \`ux\`, \`plan\`.
3. **Change no code.**
4. **Report at the end**: each issue number.
`;
    expect(upgradeStoredAuditPrompt(stale)).toBe(current);
  });

  it('returns null for an already-current prompt, so callers count real upgrades', () => {
    expect(upgradeStoredAuditPrompt(current)).toBeNull();
  });

  it('returns null when the user replaced the How-to-run section', () => {
    expect(upgradeStoredAuditPrompt(`${mission}${AUDIT_CONTRACT_HEADING}\n\nJust report findings in chat.\n`)).toBeNull();
  });

  it('returns null when the user ADDED a step to an otherwise-shipped contract', () => {
    // The anchor gate alone passes here — every shipped sentence is still
    // present — so without the heading subset check the refresh would replace
    // the whole contract and silently delete the user's own step.
    const withExtraStep = current.replace(
      '9. **Redact before you publish.**',
      '9. **Always check the billing module first.** It is our riskiest area.\n10. **Redact before you publish.**'
    );
    expect(withExtraStep).not.toBe(current);
    expect(upgradeStoredAuditPrompt(withExtraStep)).toBeNull();
  });

  it('still upgrades a stale contract whose headings are all ones we shipped', () => {
    // Guards the subset check from the opposite failure: a retired step title
    // dropped from the known set turns into a silent refusal to upgrade every
    // job still carrying it, which is the bug migration 294 already had.
    const retiredTitles = `${mission}${AUDIT_CONTRACT_HEADING}
1. **Pick a bounded slice and say so first.** Audit one area.
2. **Read the actual code.** Cite file:line.
3. \`gh issue create --title "..."\` with **Problem**, **Impact**, **Fix**, and **Acceptance criteria**.
4. **Cap yourself at 5 issues.**
5. **Change no code.**
6. **Report at the end**: each issue number.
`;
    expect(upgradeStoredAuditPrompt(retiredTitles)).toBe(current);
  });

  it('returns null for a prompt that is not a preset render at all', () => {
    expect(upgradeStoredAuditPrompt('Refactor the billing module and open a PR.')).toBeNull();
    expect(upgradeStoredAuditPrompt(undefined)).toBeNull();
    expect(upgradeStoredAuditPrompt(null)).toBeNull();
  });
});

describe('matchStoredAuditPreset', () => {
  // The recognition half of the refresh above, now also the input to #6381's
  // conversion — the same rule decides whether a stored prompt may be replaced
  // and whether it may be mapped onto a shipped scheduled task. A prompt the
  // user edited must fail BOTH, or the conversion trades their text for a
  // shipped audit that runs something else with their quota.
  const preset = QUOTA_BURN_PROMPT_PRESETS[0];
  const current = preset.params.prompt;
  const mission = current.slice(0, current.indexOf(AUDIT_CONTRACT_HEADING));

  it('names the preset a stored render still is, across contract revisions', () => {
    expect(matchStoredAuditPreset(current)).toBe(preset);
    const stale = `${mission}${AUDIT_CONTRACT_HEADING}
1. **Pick a bounded slice and say so first.** Audit one area.
2. \`gh issue create --title "..."\`. Suggested labels: \`ux\`, \`plan\`.
3. **Change no code.**
4. **Report at the end**: each issue number.
`;
    expect(matchStoredAuditPreset(stale)).toBe(preset);
  });

  it('refuses an edited mission, an edited contract, and a prompt of the user\'s own', () => {
    expect(matchStoredAuditPreset(current.replace(mission, `${mission}Also check the billing module.\n\n`))).toBeNull();
    expect(matchStoredAuditPreset(`${mission}${AUDIT_CONTRACT_HEADING}\n\nJust report findings in chat.\n`)).toBeNull();
    expect(matchStoredAuditPreset('Refactor the billing module and open a PR.')).toBeNull();
    expect(matchStoredAuditPreset(null)).toBeNull();
  });
});

describe('the scheduled audit each preset converts to', () => {
  it('names an active audit type for every preset', () => {
    expect(Object.keys(AUDIT_TASK_TYPE_BY_PRESET_ID).sort()).toEqual(QUOTA_BURN_PROMPT_PRESETS.map(({ id }) => id).sort());
    for (const type of Object.values(AUDIT_TASK_TYPE_BY_PRESET_ID)) expect(AUDIT_TASK_TYPES.has(type), type).toBe(true);
  });
});

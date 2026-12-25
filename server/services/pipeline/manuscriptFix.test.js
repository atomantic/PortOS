import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeFix, PROMPT_EXAMPLE_PLACEHOLDERS } from './manuscriptFix.js';

describe('normalizeFix — echoed-placeholder guard', () => {
  // One target section whose content is real manuscript text.
  const targets = [{ issueId: 'issue-1', stageId: 'pipeline-script', number: 1, title: '', content: 'PAGE 1\nPANEL 1\nJack climbs.' }];

  const realEdit = { issueNumber: 1, find: 'Jack climbs.', replace: 'Jack climbs, breathless.' };

  it('produces a usable fix for a real find/replace', () => {
    const fix = normalizeFix({ edits: [realEdit] }, targets);
    expect(fix).not.toBeNull();
    expect(fix.find).toBe('Jack climbs.');
    expect(fix.replace).toBe('Jack climbs, breathless.');
    expect(fix.fuzzy).toBeUndefined();
  });

  it('drops an edit that echoes the current bracketed placeholders → null fix', () => {
    const fix = normalizeFix({
      edits: [{
        issueNumber: 1,
        find: '<paste the verbatim manuscript span you are replacing>',
        replace: '<that same span, rewritten to close the gap>',
        note: '<optional short note explaining this edit>',
      }],
    }, targets);
    expect(fix).toBeNull();
  });

  it('drops an edit that echoes the prior prose-style placeholders (un-migrated install)', () => {
    const fix = normalizeFix({
      edits: [{
        issueNumber: 1,
        find: "a verbatim excerpt copied EXACTLY from that issue's manuscript above — the span you are replacing",
        replace: 'that same span rewritten to close the gap',
      }],
    }, targets);
    expect(fix).toBeNull();
  });

  it('keeps the real edits when a response mixes a real edit with an echoed one', () => {
    const fix = normalizeFix({
      edits: [
        { issueNumber: 1, find: '<that same span, rewritten to close the gap>', replace: '<that same span, rewritten to close the gap>' },
        realEdit,
      ],
    }, targets);
    expect(fix).not.toBeNull();
    expect(fix.edits).toHaveLength(1);
    expect(fix.edits[0].find).toBe('Jack climbs.');
  });

  it('pins the bracketed placeholders to the live prompt example (drift catch)', () => {
    // The guard hardcodes the prompt's example values; if the prompt example's
    // find/replace wording changes without updating PROMPT_EXAMPLE_PLACEHOLDERS,
    // a fresh echo would slip through. Assert the current bracketed strings still
    // appear verbatim in the shipped prompt so that coupling can't silently rot.
    const promptPath = join(
      import.meta.dirname,
      '../../../data.reference/prompts/stages/pipeline-manuscript-fix.md',
    );
    const prompt = readFileSync(promptPath, 'utf-8');
    const bracketed = [...PROMPT_EXAMPLE_PLACEHOLDERS].filter((s) => s.startsWith('<'));
    expect(bracketed.length).toBeGreaterThan(0);
    for (const placeholder of bracketed) {
      expect(prompt).toContain(placeholder);
    }
  });
});

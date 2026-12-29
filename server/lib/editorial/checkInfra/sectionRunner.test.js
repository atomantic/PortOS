import { describe, it, expect, vi } from 'vitest';
import { runSectionCheck } from './sectionRunner.js';

describe('runSectionCheck', () => {
  it('returns an empty array without invoking visit when ctx.sections is missing or not an array', () => {
    const visit = vi.fn();
    expect(runSectionCheck({}, { category: 'style', visit })).toEqual([]);
    expect(runSectionCheck({ sections: null }, { category: 'style', visit })).toEqual([]);
    expect(runSectionCheck({ sections: 'not-an-array' }, { category: 'style', visit })).toEqual([]);
    expect(visit).not.toHaveBeenCalled();
  });

  it('stamps sectionIssue location/issueNumber and severityDefault on emitted findings', () => {
    const findings = runSectionCheck(
      {
        severityDefault: 'low',
        sections: [
          { number: 3, content: 'Issue three text.' },
          { number: null, content: 'Unnumbered text.' },
          { number: 1.5, content: 'Non-integer number.' },
          {},
        ],
      },
      {
        category: 'dialogue',
        visit: (_s, emit, { text, number, location }) => {
          emit({
            problem: `text="${text}"`,
            suggestion: `loc=${location},num=${number}`,
            anchorQuote: text,
          });
        },
      },
    );

    expect(findings).toEqual([
      {
        severity: 'low',
        category: 'dialogue',
        location: 'Issue 3',
        issueNumber: 3,
        problem: 'text="Issue three text."',
        suggestion: 'loc=Issue 3,num=3',
        anchorQuote: 'Issue three text.',
      },
      {
        severity: 'low',
        category: 'dialogue',
        location: 'Manuscript',
        issueNumber: null,
        problem: 'text="Unnumbered text."',
        suggestion: 'loc=Manuscript,num=null',
        anchorQuote: 'Unnumbered text.',
      },
      {
        severity: 'low',
        category: 'dialogue',
        location: 'Manuscript',
        issueNumber: null,
        problem: 'text="Non-integer number."',
        suggestion: 'loc=Manuscript,num=null',
        anchorQuote: 'Non-integer number.',
      },
      {
        severity: 'low',
        category: 'dialogue',
        location: 'Manuscript',
        issueNumber: null,
        problem: 'text=""',
        suggestion: 'loc=Manuscript,num=null',
        anchorQuote: '',
      },
    ]);
  });

  it('allows emit fields to override severity while defaulting omitted or undefined severity', () => {
    const findings = runSectionCheck(
      {
        severityDefault: 'low',
        sections: [{ number: 1, content: 'A' }],
      },
      {
        category: 'style',
        visit: (_s, emit) => {
          emit({ severity: 'medium', problem: 'escalated', suggestion: 's1', anchorQuote: 'a1' });
          emit({ severity: undefined, problem: 'fallback', suggestion: 's2', anchorQuote: 'a2' });
        },
      },
    );

    expect(findings.map((f) => f.severity)).toEqual(['medium', 'low']);
  });

  it('enforces ctx.config.maxFindings, returns capacity boolean from emit, and skips remaining sections', () => {
    const visited = [];
    const emitResults = [];
    const findings = runSectionCheck(
      {
        severityDefault: 'low',
        config: { maxFindings: 2, customFlag: true },
        sections: [
          { number: 1, content: 'First' },
          { number: 2, content: 'Second' },
          { number: 3, content: 'Third' },
        ],
      },
      {
        category: 'style',
        defaultMax: 10,
        visit: (section, emit, { cfg }) => {
          visited.push({ number: section.number, customFlag: cfg.customFlag });
          emitResults.push(emit({ problem: `p-${section.number}-a`, suggestion: 's', anchorQuote: '' }));
          // Second emit in section 2 should be ignored once cap is already reached.
          if (section.number === 2) {
            emitResults.push(emit({ problem: `p-${section.number}-b`, suggestion: 's', anchorQuote: '' }));
          }
        },
      },
    );

    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.problem)).toEqual(['p-1-a', 'p-2-a']);
    expect(emitResults).toEqual([true, false, false]);
    expect(visited).toEqual([
      { number: 1, customFlag: true },
      { number: 2, customFlag: true },
    ]);
  });

  it('uses defaultMax (defaulting to 20) when ctx.config.maxFindings is unset and handles maxFindings: 0', () => {
    const sections = Array.from({ length: 25 }, (_, i) => ({ number: i + 1, content: `s${i + 1}` }));

    const defaultCapped = runSectionCheck(
      { severityDefault: 'low', sections },
      { category: 'style', visit: (_s, emit, { text }) => { emit({ problem: text, suggestion: '', anchorQuote: '' }); } },
    );
    expect(defaultCapped).toHaveLength(20);

    const customDefaultCapped = runSectionCheck(
      { severityDefault: 'low', sections },
      { category: 'style', defaultMax: 3, visit: (_s, emit, { text }) => { emit({ problem: text, suggestion: '', anchorQuote: '' }); } },
    );
    expect(customDefaultCapped).toHaveLength(3);

    const visitZero = vi.fn();
    const zeroCapped = runSectionCheck(
      { severityDefault: 'low', config: { maxFindings: 0 }, sections },
      { category: 'style', visit: visitZero },
    );
    expect(zeroCapped).toEqual([]);
    expect(visitZero).not.toHaveBeenCalled();
  });
});

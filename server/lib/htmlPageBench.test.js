import { describe, expect, it } from 'vitest';
import {
  HTML_PAGE_DEFAULT_BRIEF, HTML_PAGE_DEFAULT_BRIEFS, HTML_PAGES_MAX, extractHtmlDocument, extractHtmlPagePlan, htmlPagePlanPrompt, htmlPagePrompt, htmlPagePromptParts, scoreHtmlPage, scoreHtmlPages,
} from './htmlPageBench.js';

const good = `<!doctype html><html><head><style>body{margin:0}</style></head><body><canvas></canvas><script>${'let a=1;'.repeat(200)}</script></body></html>`;

describe('brief', () => {
  it('starts every page slot on the generic guidelines, which leave the subject to the model', () => {
    expect(HTML_PAGE_DEFAULT_BRIEFS).toHaveLength(HTML_PAGES_MAX);
    expect(new Set(HTML_PAGE_DEFAULT_BRIEFS)).toEqual(new Set([HTML_PAGE_DEFAULT_BRIEF]));
    expect(HTML_PAGE_DEFAULT_BRIEF).toBe('- look stunning\n- original\n- go full creative mode');
  });

  it('puts the brief into the prompt exactly as written, between the fixed parts the form shows', () => {
    const brief = '  Make a lighthouse.\n\nWith "quotes", {braces} and $1 in it.  ';
    const { before, after } = htmlPagePromptParts();
    expect(htmlPagePrompt(brief)).toBe(before + brief + after);
    expect(after).toContain('<!doctype html>');
  });

  it('asks for a plan from the brief as written, then carries that plan into the page prompt', () => {
    const brief = '- look stunning\n- original';
    const plan = 'A tide-pool explorer with a drifting canvas.';
    const { planBefore, planAfter, before, planLabel, after } = htmlPagePromptParts();
    expect(htmlPagePlanPrompt(brief)).toBe(planBefore + brief + planAfter);
    expect(htmlPagePrompt(brief, plan)).toBe(before + brief + planLabel + plan + after);
  });

  it('reads the plan from a reply without an inline reasoning block', () => {
    expect(extractHtmlPagePlan('<think>hmm</think>\n\n  The plan.  ')).toBe('The plan.');
    expect(extractHtmlPagePlan('   ')).toBe('');
    expect(extractHtmlPagePlan('<think>cut off at the token limit')).toBe('');
  });
});

describe('extractHtmlDocument', () => {
  it('cuts the document out of a fence and a following line, and drops prose after </html>', () => {
    expect(extractHtmlDocument(`Sure!\n\`\`\`html\n${good}\n\`\`\`\nEnjoy`)).toBe(good);
    expect(extractHtmlDocument(`Here it is:\n${good}\nThanks`)).toBe(good);
  });
  it('takes the last complete document, so a plan that mentions the doctype is skipped', () => {
    const plan = 'After you approve this plan, the reply is only the document, starting at `<!doctype html>`.';
    expect(extractHtmlDocument(`${plan}\n\n${good}`)).toBe(good);
    expect(extractHtmlDocument(plan)).toBe('');
  });
  it('does not treat reasoning prose or a bare fragment as a page', () => {
    expect(extractHtmlDocument('Let me think. I will use an <svg> for the orbits and a <div> for the controls, then write the code.')).toBe('');
    expect(extractHtmlDocument('<header>bare fragment</header><main></main>')).toBe('');
    expect(extractHtmlDocument(`Here it is: ${good}`)).toBe('');
  });
  it('rejects a truncated document and a reply without HTML', () => {
    expect(extractHtmlDocument(good.replace('</html>', ''))).toBe('');
    expect(extractHtmlDocument('<!doctype html>\n<html><body>cut')).toBe('');
    expect(extractHtmlDocument('I cannot do that.')).toBe('');
    expect(extractHtmlDocument('')).toBe('');
  });
});

describe('scoreHtmlPage', () => {
  it('passes a complete self-contained document', () => {
    const { checks, passed, total } = scoreHtmlPage(good);
    expect(passed).toBe(total);
    expect(checks.every((c) => c.ok)).toBe(true);
  });
  it.each([
    ['an external script', good.replace('<script>', '<script src="https://cdn.example.com/a.js">'), 'self-contained'],
    ['a stylesheet import', good.replace('body{margin:0}', '@import url("https://fonts.example.com/f.css");'), 'self-contained'],
    ['a network request', good.replace('let a=1;', 'fetch("/api");'), 'self-contained'],
    ['a missing closing tag', good.replace('</html>', ''), 'document'],
    ['a stub', '<!doctype html><html><body>hi</body></html>', 'size'],
    ['placeholder style and script', good.replace(/<style>[\s\S]*?<\/style>/, '<style>...</style>').replace(/<script>[\s\S]*?<\/script>/, '<script>…</script>'), 'real-code'],
  ])('flags %s', (_label, html, id) => {
    expect(scoreHtmlPage(html).checks.find((c) => c.id === id).ok).toBe(false);
  });
  it('does not count a commented-out network call against the page', () => {
    expect(scoreHtmlPage(good.replace('let a=1;', '// fetch("x")\nlet a=1;')).checks.find((c) => c.id === 'self-contained').ok).toBe(true);
    expect(scoreHtmlPage(good.replace('let a=1;', 'const sea = "waves lengthen across the fetch";')).checks.find((c) => c.id === 'self-contained').ok).toBe(true);
    expect(scoreHtmlPage(good.replace('let a=1;', 'fetch ("/api");')).checks.find((c) => c.id === 'self-contained').ok).toBe(false);
  });
});

describe('scoreHtmlPages', () => {
  it('is passed, partial or failed by how many pages are complete', () => {
    expect(scoreHtmlPages([{ html: good }, { html: good }]).verdict).toBe('passed');
    expect(scoreHtmlPages([{ html: good }, { html: '' }])).toMatchObject({ verdict: 'partial', complete: 1, pageCount: 2 });
    expect(scoreHtmlPages([{ html: '' }, { html: 'x' }]).verdict).toBe('failed');
    expect(scoreHtmlPages([]).verdict).toBe('failed');
  });
});

import { describe, expect, it } from 'vitest';
import { shotFinishingSchema } from '../shotEffectsValidation.js';
import { normalizeShotText, shotTextCard, shotTextForCut, splitShotText } from '../shotText.js';
import { addTitleVersion, finishingWithDesignsOff, normalizeTitleDesign, TITLE_DESIGN_LIMITS, TITLE_DESIGN_PAINTER_SOURCE, titleCodeProblem, titleDesignExpression } from './titleDesign.js';

const code = 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }';
const version = (id, extra = {}) => ({ id, code, ...extra });
const text = (design, extra = {}) => normalizeShotText({ text: 'Harbor Days', subtitle: 'A summer', font: 'serif', ...extra, design });

describe('title design code', () => {
  it('refuses code that could read a clock, reach out, or freeze the words into it', () => {
    expect(titleCodeProblem(code)).toBeNull();
    expect(titleCodeProblem('const { title, t } = env; function render(ctx, env) { const { title } = env; ctx.fillText(title, 0, 0); }')).toBeNull();
    for (const bad of ['Math.random()', 'Date.now()', 'performance.now()', 'setTimeout(draw)', "fetch('/x')", 'new Image()', "eval('1')", 'window.top', "document['cookie']", 'import("x")', '"</script>"']) {
      expect(titleCodeProblem(code.replace('}', `; ${bad}; }`)), bad).toMatch(/not available/);
    }
    expect(titleCodeProblem("function render(ctx, env) { ctx.fillText('Harbor Days', 0, 0); }")).toMatch(/env\.title/);
    expect(titleCodeProblem('ctx.fillText(env.title)')).toMatch(/function render/);
    expect(titleCodeProblem(code + ' '.repeat(TITLE_DESIGN_LIMITS.codeMax))).toMatch(/limit/);
  });

  it('gives every frame a clean canvas and the same numbers, whatever was drawn before', () => {
    const frames = [];
    const source = 'let count = 0; function render(ctx, env) { count += 1; ctx.log({ title: env.title, t: env.t, left: env.left, progress: env.progress, u: env.u, r: env.random(3), font: env.fonts.playfair }); }';
    const page = new Function(`${TITLE_DESIGN_PAINTER_SOURCE}; return { paintTitleDesign, design: ${titleDesignExpression(source)} };`)();
    const ctx = { canvas: { width: 5, height: 5 }, log: (frame) => frames.push(frame) };
    const frame = { title: 'Harbor Days', subtitle: '', t: 1, durationSec: 4, width: 1920, height: 540 };
    page.paintTitleDesign(ctx, page.design, frame);
    page.paintTitleDesign(ctx, page.design, frame);
    expect(ctx.canvas).toEqual({ width: 1920, height: 540 });
    expect(frames[0]).toMatchObject({ title: 'Harbor Days', t: 1, left: 3, progress: 0.25, u: 0.5, font: '"MV Title Playfair"' });
    expect(frames[1]).toEqual(frames[0]);
  });
});

describe('a design on a shot\'s text', () => {
  it('keeps the newest versions, shows the new one, and drops unusable code', () => {
    let design = null;
    for (let n = 1; n <= TITLE_DESIGN_LIMITS.versionsMax + 2; n++) design = addTitleVersion(design, version(`v${n}`), 'Slow and warm');
    expect(design).toMatchObject({ active: 'v8', brief: 'Slow and warm' });
    expect(design.versions.map(({ id }) => id)).toEqual(['v3', 'v4', 'v5', 'v6', 'v7', 'v8']);
    // A design finished while the simple style showed is what the person asked for, so it shows.
    expect(addTitleVersion({ ...design, off: true }, version('v9')).off).toBeUndefined();
    expect(normalizeTitleDesign({ active: 'gone', versions: [version('ok'), { id: 'bad', code: 'fetch()' }] })).toEqual({ active: 'ok', versions: [version('ok')] });
    expect(normalizeTitleDesign({ versions: [{ id: 'bad', code: '' }] })).toBeNull();
  });

  it('draws the words with the active version, and with the simple style while the design is off', () => {
    const design = { active: 'b', versions: [version('a'), version('b', { code: `${code} // b` })] };
    expect(shotTextCard(text(design), 2, 6)).toMatchObject({ title: 'Harbor Days', designCode: `${code} // b`, startSec: 2, endSec: 6 });
    expect(shotTextCard(text({ ...design, off: true }), 2, 6).designCode).toBeUndefined();
    // A cut holds what it draws, not the other attempts.
    expect(shotTextForCut(text(design)).design.versions.map(({ id }) => id)).toEqual(['b']);
    expect(shotTextForCut(text({ ...design, off: true })).design).toBeUndefined();
  });

  it('is accepted by the finishing contract, which refuses other keys and unusable code', () => {
    const effect = text({ active: 'a', versions: [version('a', { note: 'Slower', model: 'opus' })] });
    expect(shotFinishingSchema.safeParse({ textEffect: effect }).success).toBe(true);
    const broken = (design) => shotFinishingSchema.safeParse({ textEffect: { ...effect, design } }).success;
    expect(broken({ ...effect.design, extra: 1 })).toBe(false);
    expect(broken({ active: 'a', versions: [version('a', { code: `${code} fetch()` })] })).toBe(false);
  });

  it('leaves code from a shared film off until it is picked here', () => {
    const finishing = { frame: { aspect: '16:9' }, shots: { a: { prompt: 'Rain', textEffect: text({ active: 'a', versions: [version('a')] }) }, b: { prompt: 'Sun' } } };
    const off = finishingWithDesignsOff(finishing);
    expect(off.shots.a).toMatchObject({ prompt: 'Rain', textEffect: { text: 'Harbor Days', design: { off: true, versions: [version('a')] } } });
    expect(off.shots.b).toBe(finishing.shots.b);
    expect(finishingWithDesignsOff(undefined)).toBeUndefined();
  });
});

it('moves text that starts in a split shot\'s second half there, on the same film time', () => {
  const effect = text(null, { startSec: 3.5, endSec: 5 });
  const [first, later] = splitShotText(effect, 3);
  expect(first).toBeUndefined();
  expect(shotTextCard(later, 3, 8)).toMatchObject({ startSec: 3.5, endSec: 5 });
  expect(splitShotText({ ...effect, startSec: 1 }, 3)[1]).toBeUndefined();
});

// @vitest-environment node
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

import stripColorMixPolyfill from '../../postcss.stripColorMixPolyfill.js';

const run = async (css) => (await postcss([stripColorMixPolyfill()]).process(css, { from: undefined })).css;
const SUPPORTS = '@supports (color:color-mix(in lab, red, red))';

describe('stripColorMixPolyfill', () => {
  it('unwraps the query and drops the sibling fallback it shadows', async () => {
    const out = await run(
      `.a{border-color:color-mix(in srgb, red 40%, transparent)}${SUPPORTS}{.a{border-color:color-mix(in oklab, blue 40%, transparent)}}`,
    );
    expect(out).not.toContain('@supports');
    expect(out).not.toContain('in srgb');
    expect(out).toContain('.a{border-color:color-mix(in oklab, blue 40%, transparent)}');
  });

  it('keeps unrelated declarations in the fallback rule', async () => {
    const out = await run(`.a{color:red;border-color:green}${SUPPORTS}{.a{color:color-mix(in oklab, blue 50%, transparent)}}`);
    expect(out).toContain('border-color:green');
    expect(out).not.toContain('color:red');
    expect(out).toContain('color:color-mix(in oklab');
  });

  it('does not touch a different selector\'s rule', async () => {
    const out = await run(`.b{color:red}${SUPPORTS}{.a{color:color-mix(in oklab, blue 50%, transparent)}}`);
    expect(out).toContain('.b{color:red}');
    expect(out).toContain('.a{color:color-mix(in oklab');
  });

  it('handles the fallback nested inside an outer @supports', async () => {
    const out = await run(
      `@supports (contain-intrinsic-size:1px){::placeholder{color:currentColor}${SUPPORTS}{::placeholder{color:color-mix(in oklab, currentcolor 50%, transparent)}}}`,
    );
    expect(out).toContain('@supports (contain-intrinsic-size:1px)');
    expect(out).not.toContain('color:currentColor');
    expect(out).toContain('color:color-mix(in oklab, currentcolor 50%, transparent)');
    expect(out).not.toContain('color-mix(in lab');
  });

  it('handles declarations nested directly in the rule', async () => {
    const out = await run(`.a{color:red;${SUPPORTS}{color:color-mix(in oklab, blue 50%, transparent)}}`);
    expect(out).not.toContain('@supports');
    expect(out).not.toContain('color:red');
    expect(out).toContain('color:color-mix(in oklab');
  });

  it('leaves other @supports queries alone', async () => {
    const css = '@supports (height:1dvh){.a{height:100dvh}}';
    expect(await run(css)).toBe(css);
  });
});

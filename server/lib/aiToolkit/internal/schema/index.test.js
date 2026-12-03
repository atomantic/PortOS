import { describe, expect, it, vi } from 'vitest';
import { z } from './index.js';

const validatorRegressionCases = () => {
  const reject = (_value, ctx) => {
    ctx.addIssue({ code: 'custom', message: 'bad' });
    return z.NEVER;
  };
  const part = z.intersection(
    z.object({ id: z.string().trim().min(2) }),
    z.object({ pos: z.tuple([z.number(), z.number()]).default([0, 0]) }),
  );
  const rejectedOptions = [{ code: 'custom', path: ['opts'], message: 'bad' }];

  return {
    transform: [z.object({ opts: z.unknown().transform(reject) }), { opts: 5 }, rejectedOptions],
    preprocess: [z.object({ opts: z.preprocess(reject, z.string()) }), { opts: 5 }, rejectedOptions],
    intersection: [
      z.object({ part }),
      { part: { id: ' 5 ' } },
      [{
        code: 'too_small', origin: 'string', minimum: 2, inclusive: true,
        path: ['part', 'id'], message: 'Too small: expected string to have >=2 characters',
      }],
      { part: { id: '5', pos: [0, 0] } },
    ],
  };
};

describe('owned schema parser regressions', () => {
  it.each(Object.entries(validatorRegressionCases()))(
    'preserves the %s issues and refinement behavior',
    (_name, [schema, input, issues, refinementInput]) => {
      const refine = vi.fn(() => true);
      const parsed = schema.refine(refine).safeParse(input);

      expect(parsed.success).toBe(false);
      expect(parsed.error.issues).toEqual(issues);
      expect(refine.mock.calls).toEqual(refinementInput ? [[refinementInput]] : []);
    },
  );

  it('stops at the first 1,000 ordered issues and leaves the remaining fields unread', () => {
    const item = z.string();
    const last = vi.fn(() => 0);
    const fields = { preceding: 0, items: Array(1_000).fill(0), get last() { return last(); } };
    const schema = z.object({ preceding: item, items: z.array(item), last: item });

    const parsed = schema.safeParse(fields);

    expect(parsed.success).toBe(false);
    expect(parsed.error.truncated).toBe(true);
    expect(parsed.error.issues.map(({ path }) => path)).toEqual([
      ['preceding'], ...Array.from({ length: 999 }, (_, index) => ['items', index]),
    ]);
    expect(parsed.error.message).toContain('Additional validation details omitted.');
    expect(last).not.toHaveBeenCalled();
  });

  it('preserves fallback behavior when an earlier union choice fills its issue budget', () => {
    const values = Array(1_001).fill(false);
    const schema = z.union([z.array(z.string()), z.array(z.boolean())]);
    expect(schema.safeParse(values)).toEqual({ success: true, data: values });
  });

  it('parses deeply nested JSON up to its depth limit and reports one root issue beyond it', () => {
    const schema = z.strictObject({ literal: z.json() });
    let literal = 'leaf';
    for (let index = 0; index < 750; index += 1) literal = [literal];
    expect(schema.safeParse({ literal }).success).toBe(true);

    for (let index = 750; index < 5000; index += 1) literal = [literal];
    const parsed = schema.safeParse({ literal });
    expect(parsed.success).toBe(false);
    expect(parsed.error.issues).toEqual([{ code: 'custom', path: [], message: 'input is nested too deeply' }]);
  });

  it.each([
    ['refinement', apply => z.string().refine(apply)],
    ['transform', apply => z.string().transform(apply)],
  ])('propagates a RangeError raised by a %s', (_name, build) => {
    const error = new RangeError('callback failed');
    const schema = build(() => { throw error; });
    expect(() => schema.safeParse('input')).toThrow(error);
  });
});

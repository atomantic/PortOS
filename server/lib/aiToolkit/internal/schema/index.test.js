import { describe, expect, it, vi } from 'vitest';
import { validatorRegressionCases } from '../../../../test/fixtures/zodParity/parityCases.js';
import { z } from './index.js';

describe('owned schema parser regressions', () => {
  it.each(Object.entries(validatorRegressionCases(z)))(
    'preserves the %s issues and refinement behavior',
    (_name, [schema, input, issues, refinementInput]) => {
      const refine = vi.fn(() => true);
      const parsed = schema.refine(refine).safeParse(input);

      expect(parsed.success).toBe(false);
      expect(parsed.error.issues).toEqual(issues);
      expect(refine.mock.calls).toEqual(refinementInput ? [[refinementInput]] : []);
    },
  );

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

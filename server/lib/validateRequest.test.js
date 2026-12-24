import { describe, expect, it, vi } from 'vitest';
import { failValidation, sendErrorResponse } from './errorHandler.js';
import { z } from './schema/index.js';
import { validateRequest } from './validateRequest.js';
import { startWorldRunSchema } from './worldBuilder/worldBuilderValidation.js';

describe('validateRequest', () => {
  it('preserves ordered messages for a few invalid fields', () => {
    const schema = z.object({ first: z.string(), second: z.number(), third: z.boolean() });
    expect(() => validateRequest(schema, { first: false, second: false, third: '' }))
      .toThrow(expect.objectContaining({
        status: 400,
        code: 'VALIDATION_ERROR',
        context: {
          details: [
            { path: 'first', message: 'Invalid input: expected string, received boolean' },
            { path: 'second', message: 'Invalid input: expected number, received boolean' },
            { path: 'third', message: 'Invalid input: expected boolean, received string' },
          ],
        },
      }));
  });

  it('returns the first 100 details and the exact count from a complete parse', () => {
    const schema = z.tuple([], z.string());
    expect(() => validateRequest(schema, Array(101).fill(null))).toThrow(expect.objectContaining({
      status: 400,
      code: 'VALIDATION_ERROR',
      context: {
        details: Array.from({ length: 100 }, (_, index) => ({
          path: String(index), message: 'Invalid input: expected string, received null',
        })),
        issueCount: 101,
        truncated: true,
      },
    }));
  });

  it('keeps the HTTP envelope bounded for long paths and messages', () => {
    const name = 'é'.repeat(2_100);
    const rule = z.string('✸'.repeat(2_100));
    const schema = z.object({ [name]: z.tuple(Array(12).fill(rule)) });
    const parsed = schema.safeParse({ [name]: Array(12).fill(false) });
    expect(parsed.success).toBe(false);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

    sendErrorResponse(res, parsed.error);

    expect(res.status).toHaveBeenCalledWith(400);
    const [body] = res.json.mock.calls[0];
    expect(body.context).toMatchObject({ issueCount: 12, truncated: true });
    expect(body.context.details[0].path).toMatch(/…$/);
    expect(body.context.details[0].message).toMatch(/…$/);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(64 * 1024);
    expect(() => failValidation(parsed)).toThrow(expect.objectContaining({
      message: 'Validation failed',
      context: body.context,
    }));
  });
});

describe('validateRequest on a union no form accepts', () => {
  const detailsFor = (schema, data) => {
    try {
      validateRequest(schema, data);
    } catch (error) {
      return error.context.details;
    }
    throw new Error('expected a refusal');
  };
  const target = { type: 'concept', catalogId: 'example' };

  it('names the missing field of the form the kind selects', () => {
    expect(detailsFor(startWorldRunSchema, { kind: 'review' }))
      .toEqual([{ path: 'target', message: 'Invalid input: expected object, received undefined' }]);
  });

  it.each([{ kind: 'bogus' }, {}])('lists the allowed kinds for %j', (data) => {
    const [detail, ...rest] = detailsFor(startWorldRunSchema, data);
    expect(rest).toEqual([]);
    expect(detail.path).toBe('kind');
    for (const kind of ['concept', 'assemble', 'animate', 'direct', 'review', 'improve']) {
      expect(detail.message).toContain(`"${kind}"`);
    }
  });

  it('names an extra key', () => {
    expect(detailsFor(startWorldRunSchema, { kind: 'review', target, extra: 1 }))
      .toEqual([{ path: '', message: 'Unrecognized key: "extra"' }]);
  });

  it('keeps the form its kind selects when another of its fixed values is wrong', () => {
    expect(detailsFor(startWorldRunSchema, { kind: 'concept', brief: 'x', conceptType: 'bogus' }))
      .toEqual([expect.objectContaining({ path: 'conceptType' })]);
  });

  it('handles a union inside a union, under the outer path', () => {
    const inner = z.union([
      z.object({ mode: z.literal('a'), size: z.number() }).strict(),
      z.object({ mode: z.literal('b'), name: z.string() }).strict(),
    ]);
    const schema = z.object({ item: z.union([z.string(), z.object({ inner }).strict()]) });
    expect(detailsFor(schema, { item: { inner: { mode: 'b' } } }))
      .toEqual([{ path: 'item.inner.name', message: 'Invalid input: expected string, received undefined' }]);
  });

  it('names every accepted type when no form takes the value’s type', () => {
    expect(detailsFor(z.union([z.string(), z.number()]), true))
      .toEqual([{ path: '', message: 'Invalid input: expected string or number, received boolean' }]);
  });

  it('judges a second fixed field only among the forms the first one selects', () => {
    const schema = z.union([
      z.object({ kind: z.literal('a'), mode: z.literal('x') }).strict(),
      z.object({ kind: z.literal('b'), mode: z.literal('y') }).strict(),
    ]);
    expect(detailsFor(schema, { kind: 'a', mode: 'bad' }))
      .toEqual([{ path: 'mode', message: 'Invalid input: expected "x"' }]);
  });

  it('lists the kinds when another fixed field is wrong too', () => {
    const [detail] = detailsFor(startWorldRunSchema, { kind: 'bogus', conceptType: 'bogus' });
    expect(detail.path).toBe('kind');
    expect(detail.message).toContain('"concept"');
  });

  it('keeps every type of a nested union', () => {
    const schema = z.union([z.union([z.string(), z.number()]), z.boolean()]);
    expect(detailsFor(schema, null))
      .toEqual([{ path: '', message: 'Invalid input: expected string or number or boolean, received null' }]);
  });

  it('keeps a message the schema wrote for the union', () => {
    expect(detailsFor(z.union([z.string(), z.number()], 'pick a name or an id'), true))
      .toEqual([{ path: '', message: 'pick a name or an id' }]);
  });

  it('bounds the details a form contributes', () => {
    const schema = z.union([z.array(z.string()), z.string()]);
    expect(() => validateRequest(schema, Array(101).fill(null))).toThrow(expect.objectContaining({
      context: expect.objectContaining({ issueCount: 101, truncated: true }),
    }));
  });

  it('writes no leading ": " for a message about the whole body', () => {
    const parsed = startWorldRunSchema.safeParse({ kind: 'assemble', extra: 1 });
    expect(() => failValidation(parsed)).toThrow('Validation failed: Unrecognized key: "extra"');
  });
});

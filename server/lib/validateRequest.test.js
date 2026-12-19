import { describe, expect, it, vi } from 'vitest';
import { failValidation, sendErrorResponse } from './errorHandler.js';
import { quotaBurnConfigUpdateSchema } from './quota/quotaBurnValidation.js';
import { z } from './schema/index.js';
import { validateRequest } from './validateRequest.js';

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

  it('reports only the executionOptions issue when a quota burn job transform fails', () => {
    const body = {
      families: {
        codex: {
          jobs: [{ taskRef: { kind: 'builtin', taskType: 'claim-issue' }, executionOptions: 5, drain: true }],
        },
      },
    };

    expect(() => validateRequest(quotaBurnConfigUpdateSchema, body)).toThrow(expect.objectContaining({
      status: 400,
      code: 'VALIDATION_ERROR',
      context: {
        details: [{ path: 'families.codex.jobs.0.executionOptions', message: 'executionOptions must be an object' }],
      },
    }));
  });
});

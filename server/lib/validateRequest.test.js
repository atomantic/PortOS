import { describe, expect, it } from 'vitest';
import { ServerError } from './errorHandler.js';
import { quotaBurnConfigUpdateSchema } from './quotaBurnValidation.js';
import { z } from './schema/index.js';
import { validateRequest } from './validateRequest.js';

describe('validateRequest', () => {
  it('returns a 400 with all issues for a large invalid array inside an object', () => {
    const schema = z.object({ items: z.array(z.string()) });
    const length = 500_000;

    try {
      validateRequest(schema, { items: Array(length).fill(0) });
      expect.unreachable('Expected a validation failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ServerError);
      expect(error.status).toBe(400);
      expect(error.code).toBe('VALIDATION_ERROR');
      expect(error.context.details).toHaveLength(length);
      expect(error.context.details[0]).toEqual({
        path: 'items.0', message: 'Invalid input: expected string, received number',
      });
      expect(error.context.details.at(-1)).toEqual({
        path: 'items.499999', message: 'Invalid input: expected string, received number',
      });
    }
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

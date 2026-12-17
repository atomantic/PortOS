import { describe, expect, it } from 'vitest';
import { validatedInputs } from './routeInputBindings.js';

// Whether a handler validates at all is pinned by the route-validation guard's
// recognizer cases; these pin which schema and whether it saw the whole input.
describe('validatedInputs', () => {
  it.each([
    ['validateRequest(fooSchema, req.body)', { schema: 'fooSchema', whole: true }],
    ['validateRequest(fooSchema.partial(), req.body || {})', { schema: 'fooSchema.partial()', whole: true }],
    ["parseBody(fooSchema, req.body ?? {}, 'label')", { schema: 'fooSchema', whole: true }],
    ['fooSchema.safeParse(req.body)', { schema: 'fooSchema', whole: true }],
    ['fooSchema.pick({ id: true }).strict().safeParse(req.body)', { schema: 'fooSchema.pick({id:true}).strict()', whole: true }],
    ['fooBodySchema.parse(req.body)', { schema: 'fooBodySchema', whole: true }],
    ['const body = req.body; validateRequest(fooSchema, body)', { schema: 'fooSchema', whole: true }],
    ['const { password, ...rest } = req.body; validateRequest(fooSchema, rest)', { schema: 'fooSchema', whole: true }],
    ['validateRequest(fooSchema, { ...req.body, id: req.params.id })', { schema: 'fooSchema', whole: false }],
    ['validateRequest(fooSchema, coerce(req.body))', { schema: 'fooSchema', whole: false }],
  ])('%s', (call, expected) => {
    expect(validatedInputs(call, 'req.body')).toEqual([expected]);
  });

  it('ignores a schema mentioning the input and calls that only read one field', () => {
    expect(validatedInputs('validateRequest(schemaFor(req.body.kind), req.params)', 'req.body')).toEqual([]);
    expect(validatedInputs('validateRequest(nameSchema, req.body.name)', 'req.body')).toEqual([]);
  });

  it('separates the body from the query', () => {
    const handler = 'validateRequest(querySchema, req.query); validateRequest(bodySchema, req.body);';
    expect(validatedInputs(handler, 'req.query')).toEqual([{ schema: 'querySchema', whole: true }]);
    expect(validatedInputs(handler, 'req.body')).toEqual([{ schema: 'bodySchema', whole: true }]);
  });
});

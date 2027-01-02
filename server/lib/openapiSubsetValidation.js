/** Query schema for narrowing the internal OpenAPI document to one route, a path prefix or a tag. */
import { z } from './schema/index.js';

// A route as the catalog or a skill writes it: `:id`, `:id?`, `*rest` or `{id}` for parameters.
const ROUTE_PATH = /^\/(?:[A-Za-z0-9._~/-]|\{[A-Za-z0-9_]+\}|:[A-Za-z0-9_]+\??|\*[A-Za-z0-9_]+)*$/;

const routePath = z.string().max(300).regex(ROUTE_PATH, 'must be a route path that starts with "/"');

export const openapiSubsetQuerySchema = z.object({
  path: routePath.optional().describe('Only this route, with parameters as `:id` or `{id}`.'),
  prefix: routePath.optional().describe('Only this route and the routes under it.'),
  tag: z.string().min(1).max(80).optional().describe('Only the operations with this tag.'),
  method: z.string().toLowerCase().pipe(z.enum(['get', 'post', 'put', 'patch', 'delete'])).optional()
    .describe('Only this HTTP method.'),
});

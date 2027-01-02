/**
 * Shared `req.query` schemas (pagination, cache/force flags, scalar filters) for routes whose handlers parse values leniently themselves.
 *
 * Each field is a bare string: Express yields an array or object for `?k=a&k=b` / `?k[x]=1`, and
 * that is the only malformed shape rejected (400). Value leniency (a bad or absent `limit` falls
 * back to the default in `parsePagination`) stays with the handler so clients that send today's
 * values see no change; unknown keys are stripped, never rejected, for older clients and peers.
 */
import { z } from './schema/index.js';
import { ServerError } from './http/serverError.js';

const scalar = z.string().optional();
export const emptyQuerySchema = z.strictObject({});
/** `locations=omit` packs clean copies of the media that names where it was recorded. */
export const projectBundleStreamQuerySchema = z.strictObject({ locations: z.literal('omit').optional() });

/** `?limit=&offset=` as read by `parsePagination` / `isPaginationRequested` / `paginateArray`. */
export const paginationQuerySchema = z.object({ limit: scalar, offset: scalar });

export const BOUNDED_PAGE_DEFAULT_LIMIT = 100;
export const BOUNDED_PAGE_MAX_LIMIT = 500;

/**
 * Strict opt-in `?limit=&offset=` for list routes whose rows are large JSONB documents. Unlike
 * `paginationQuerySchema` (lenient, clamps in the handler) an out-of-range value is a 400, so a
 * caller cannot silently ask for more than the cap. Both fields stay optional: the route keeps its
 * legacy full-array response when neither is sent (see `isPaginationRequested`) and the SQL page
 * uses `limit` 100 when only `offset` is given.
 */
export const boundedPaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(BOUNDED_PAGE_MAX_LIMIT).optional(),
  offset: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
});

/** `summary` is the card row, `full` the stored record. */
export const listViewSchema = z.enum(['summary', 'full']);

/** `?view=` on a list of large records: the card row unless the caller asks for `full`. */
export const listViewQuerySchema = z.object({ view: listViewSchema.default('summary') });

/** `?view=` with the image-to-3D route's opt-in `?limit=&offset=` page. */
export const pagedModelListQuerySchema = boundedPaginationQuerySchema.extend(listViewQuerySchema.shape);

/** Build the `{ items, total, limit, offset }` envelope shared by every paginated list. */
export function pageEnvelope(items, total, { limit = BOUNDED_PAGE_DEFAULT_LIMIT, offset = 0 } = {}) {
  return { items, total, limit, offset };
}

/** `?limit=` alone, for handlers that only take a count. */
export const limitQuerySchema = z.object({ limit: scalar });

/** `?refresh=1|true` cache-bypass flag. */
export const refreshQuerySchema = z.object({ refresh: scalar });

/** `?ids=a,b&refresh=1` on the cross-app forge list batches. */
export const forgeBatchQuerySchema = z.object({ ids: z.string().max(4000).optional(), refresh: scalar });

/** `?fresh=1` cache-bypass flag. */
export const freshQuerySchema = z.object({ fresh: scalar });

/** `?confirm=true` guard on a destructive bulk action. */
export const confirmQuerySchema = z.object({ confirm: scalar });

/** `?force=true` override on a protected-delete guard. */
export const forceQuerySchema = z.object({ force: scalar });

/** `?defaults=1` skips hydrating the quality-schedule form from saved overrides. */
export const defaultsQuerySchema = z.object({ defaults: scalar });

/** `?runtime=` naming a local runtime to install or inspect. */
export const runtimeQuerySchema = z.object({ runtime: scalar });

/** GET /api/apps/:id/work-items. */
export const workItemsQuerySchema = z.object({ issueAuthorFilter: scalar });

/** GET /api/apps/:id/vite-host-check. */
export const viteHostCheckQuerySchema = z.object({ host: scalar });

/** GET /api/sharing/subscriptions. */
export const sharingSubscriptionsQuerySchema = z.object({ bucketId: scalar, recordKind: scalar, recordId: scalar });

/** Google and Spotify send a state nonce with both successful and denied authorizations. */
export const oauthCallbackQuerySchema = z.object({
  state: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  code: scalar,
  error: scalar,
});

/** GET /api/voice/voices and the public voice listing. */
export const voiceEngineQuerySchema = z.object({ engine: scalar });

/** GET /api/writers-room/exercises: `workId` may repeat and the handler keeps the first non-empty value. */
export const writersRoomExercisesQuerySchema = z.object({ workId: z.union([z.string(), z.array(z.string())]).optional() });

/** GET /api/providers/readiness. */
export const providerReadinessQuerySchema = z.object({ providerId: scalar });

/** POST /api/providers/readiness/setup. */
export const providerReadinessSetupQuerySchema = z.object({ provider: scalar, runtime: scalar, action: scalar });

/** POST /api/providers/readiness/serve-model. */
export const providerServeModelQuerySchema = z.object({ provider: scalar });

/** POST /api/providers/recommended-local/setup-runtime. */
export const recommendedLocalSetupQuerySchema = z.object({ runtime: scalar, action: scalar });

export const searchQuerySchema = z.object({
  q: z.string().min(2).max(200).trim()
});

/**
 * Parse a zero-based array index from an Express route parameter.
 * @param {unknown} raw - Route parameter value
 * @returns {number}
 */
export function parseIndexParam(raw) {
  const index = Number(raw);
  if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(index)) {
    throw new ServerError('Invalid index', { status: 400, code: 'INVALID_INDEX' });
  }
  return index;
}

/**
 * Parse limit/offset pagination from query params with defaults and clamping.
 * @param {object} query - req.query object
 * @param {object} options - { defaultLimit, maxLimit }
 * @returns {{ limit: number, offset: number }}
 */
export function parsePagination(query, { defaultLimit = 50, maxLimit = 200 } = {}) {
  const rawLimit = parseInt(query?.limit, 10);
  const rawOffset = parseInt(query?.offset, 10);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, maxLimit) : defaultLimit;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  return { limit, offset };
}

/**
 * Did the caller explicitly ask for pagination? True when either `limit` or
 * `offset` is present in the query string. Lets a list endpoint stay
 * backward-compatible (return the full array when neither is set) while opting
 * into a bounded `{ items, total, limit, offset }` envelope the moment a client
 * passes a pagination param.
 * @param {object} query - req.query object
 * @returns {boolean}
 */
export function isPaginationRequested(query) {
  return query?.limit !== undefined || query?.offset !== undefined;
}

/**
 * Slice an array into a bounded page using the same limit/offset parsing as
 * `parsePagination`. Returns the page plus the metadata needed to render the
 * envelope every paginated PortOS list endpoint shares.
 * @param {Array} items - the full list (already filtered/sorted by the caller)
 * @param {object} query - req.query object
 * @param {object} options - { defaultLimit, maxLimit }
 * @returns {{ items: Array, total: number, limit: number, offset: number }}
 */
export function paginateArray(items, query, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const { limit, offset } = parsePagination(query, options);
  return { items: list.slice(offset, offset + limit), total: list.length, limit, offset };
}

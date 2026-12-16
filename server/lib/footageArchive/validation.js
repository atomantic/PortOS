/** Validate the portable Public Footage catalog and bounded search requests. */
import { z } from '../schema/index.js';
import { boundedPaginationQuerySchema } from '../queryValidation.js';

export const footageShotIdSchema = z.string().max(90).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const text = max => z.string().trim().min(1).max(max);
const officialSourceUrl = z.url().max(1000).refine(value => {
  const url = URL.parse(value);
  if (!url) return false;
  return url.protocol === 'https:' && !url.username && !url.password && !url.port
    && (['archive.org', 'catalog.archives.gov'].includes(url.hostname)
      || (url.hostname === 'publicfootagearchive.com' && url.pathname === '/search/' && footageShotIdSchema.safeParse(url.searchParams.get('shot')).success));
}, 'Use an HTTPS source record at the Internet Archive, National Archives, or Public Footage');

export const footageShotSchema = z.strictObject({
  id: footageShotIdSchema,
  title: text(200),
  description: text(1500).optional(),
  visualNotes: text(1500).optional(),
  collection: text(120),
  year: text(45).optional(),
  durationSeconds: z.number().positive().max(14400),
  sourceStartSeconds: z.number().nonnegative().max(14400).optional(),
  sourceUrl: officialSourceUrl,
  rights: z.enum(['public-domain', 'review-needed']),
  credit: text(350).optional(),
  sourceIndexed: z.literal(true).optional(),
  tags: z.array(text(50)).max(20).default([]),
});

export const footageManifestSchema = z.strictObject({
  version: z.literal(1),
  source: z.literal('public-footage'),
  reportedCount: z.number().int().positive().max(1000000).optional(),
  shots: z.array(footageShotSchema).max(6000),
}).refine(({ shots }) => new Set(shots.map(({ id }) => id)).size === shots.length, 'Shot IDs must be unique');

export const footageSearchSchema = boundedPaginationQuerySchema.extend({
  q: z.string().trim().max(240).optional(),
  collection: text(120).optional(),
  local: z.enum(['1', '0']).optional(),
  rights: z.enum(['public-domain', 'review-needed']).optional(),
  minDuration: z.coerce.number().nonnegative().max(14400).optional(),
});

export const footageSyncSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.enum(['catalog', 'discover', 'posters', 'videos']) }),
  z.strictObject({ kind: z.literal('video'), id: footageShotIdSchema }),
]);

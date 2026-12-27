/** Validate bounded native file-table samples and count-only local diagnostic records. */
import { z } from './schema/index.js';
import { FILE_DESCRIPTOR_THRESHOLDS } from './fileDescriptorPressure.js';

const counter = z.string().regex(/^\d{1,20}$/);
const epoch = z.number().int().nonnegative();
const sampleFields = {
  observedAt: epoch,
  status: z.enum(['ok', 'unavailable', 'unsupported']),
  used: counter.nullable(), limit: counter.nullable(), usagePercent: z.number().finite().nonnegative().nullable(),
  severity: z.enum(['normal', 'warning', 'critical', 'unknown']),
  reason: z.enum(['read-failed', 'system-file-table-exhausted', 'process-file-limit-exhausted', 'unsupported']).nullable(),
};
export const fileDescriptorSampleSchema = z.object(sampleFields).strict().refine(sample => {
  if (sample.status === 'ok') {
    if (sample.used === null || sample.limit === null || sample.usagePercent === null || sample.reason !== null) return false;
    const used = BigInt(sample.used);
    const limit = BigInt(sample.limit);
    if (limit <= 0n || limit > 18446744073709551615n || used > 18446744073709551615n) return false;
    const { warn, critical } = FILE_DESCRIPTOR_THRESHOLDS;
    const expected = used * 100n >= limit * BigInt(critical) ? 'critical' : used * 100n >= limit * BigInt(warn) ? 'warning' : 'normal';
    return sample.severity === expected && sample.usagePercent === Number(used) / Number(limit) * 100;
  }
  return sample.used === null && sample.limit === null && sample.usagePercent === null
    && (sample.status === 'unsupported' ? sample.reason === 'unsupported' && sample.severity === 'unknown'
      : sample.reason === 'system-file-table-exhausted' ? sample.severity === 'critical'
        : sample.reason === 'process-file-limit-exhausted' ? sample.severity === 'warning'
          : sample.reason === 'read-failed' && sample.severity === 'unknown');
}, { message: 'Invalid descriptor pressure sample' });
const rowSchema = z.object({
  pid: z.number().int().positive().max(2147483647),
  name: z.string().regex(/^[a-zA-Z0-9 ._+?-]{1,32}$/),
  count: z.number().int().nonnegative().max(100_000),
}).strict();
const censusFields = {
  rows: z.array(rowSchema).max(10),
  scanned: z.number().int().nonnegative().max(4096),
  skipped: z.number().int().nonnegative().max(4096),
  partial: z.boolean(),
};
export const fileDescriptorCensusSchema = z.object(censusFields).strict();
export const fileDescriptorPressureRecordSchema = z.object({
  version: z.literal(1),
  latest: fileDescriptorSampleSchema.nullable(),
  lastKnown: fileDescriptorSampleSchema.nullable(),
  episodeAt: epoch.nullable(),
  observations: z.array(fileDescriptorSampleSchema).max(1440),
  lastCensus: z.object({ observedAt: epoch, ...censusFields }).strict().nullable(),
}).strict();

const currentDescriptorSummary = z.object({
  ...sampleFields,
  observedAt: epoch.nullable(),
  status: z.enum(['ok', 'unavailable', 'unsupported', 'stale']),
  reason: z.enum(['read-failed', 'system-file-table-exhausted', 'process-file-limit-exhausted', 'unsupported', 'not-sampled', 'stale']).nullable(),
  thresholds: z.object({ warn: z.number(), critical: z.number() }),
  lastKnown: fileDescriptorSampleSchema.nullable().optional(),
  episodeAt: epoch.nullable().optional(),
}).strict();
export const fileDescriptorPressureDetailsSchema = z.object({
  current: currentDescriptorSummary,
  observations: z.array(fileDescriptorSampleSchema).max(1440),
  lastCensus: z.object({ observedAt: epoch, ...censusFields }).strict().nullable(),
  persistenceAvailable: z.boolean(),
}).strict();

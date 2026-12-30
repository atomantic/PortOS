/**
 * Strict managed untrusted-content credentials, request bodies, caller JSON-Schema compilation and repo URL normalization.
 *
 * The contract is documented in docs/MANAGED_UNTRUSTED_API.md. Every caller
 * shape is closed (`.strict()`), and caller-supplied JSON Schemas are bounded
 * before they are compiled so a schema cannot become a denial-of-service input.
 */

import { z } from './schema/index.js';
import { UNTRUSTED_CONTENT_SOURCES } from './untrustedContentSources.js';
import { ACTOR_PRESET_ID_PATTERN, MAX_ACTOR_PRESETS } from './untrustedContent.js';

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
const source = z.enum(UNTRUSTED_CONTENT_SOURCES);
const presetId = z.string().regex(ACTOR_PRESET_ID_PATTERN);
const plainObject = z.record(z.string(), z.unknown());
const task = z.string().trim().min(1).max(8000);

export const MANAGED_UNTRUSTED_TOKEN_PATTERN = /^mu1_[a-f0-9]{64}$/;
const MANAGED_UNTRUSTED_MAX_TTL_DAYS = 365;
export const MANAGED_UNTRUSTED_MAX_CREDENTIALS = 64;

export const managedUntrustedIdSchema = id;

export const managedUntrustedCredentialSchema = z.object({
  sources: z.array(source).min(1).max(UNTRUSTED_CONTENT_SOURCES.length),
  actorPresets: z.array(presetId).max(MAX_ACTOR_PRESETS).optional(),
  repoScan: z.boolean().optional(),
  ttlDays: z.number().int().min(1).max(MANAGED_UNTRUSTED_MAX_TTL_DAYS),
  expectedCreatedAt: z.number().int().positive().nullable().optional(),
}).strict();

export const managedUntrustedCredentialDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  credentials: z.array(z.object({
    appId: id,
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    sources: z.array(source).min(1).max(UNTRUSTED_CONTENT_SOURCES.length),
    actorPresets: z.array(presetId).max(MAX_ACTOR_PRESETS),
    repoScan: z.boolean(),
    createdAt: z.number().int().positive(),
    expiresAt: z.number().int().positive(),
  }).strict()).max(MANAGED_UNTRUSTED_MAX_CREDENTIALS),
}).strict();

export const managedAnalyzeSchema = z.object({
  source,
  evidence: plainObject,
  task,
  analysisSchema: plainObject,
  actor: z.object({
    preset: presetId,
    task,
    outputSchema: plainObject,
    when: z.object({
      field: z.string().min(1).max(64),
      equals: z.union([z.string().max(200), z.number(), z.boolean(), z.null()]),
    }).strict().optional(),
  }).strict().optional(),
}).strict();

const optionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).refine(value => value !== 'none', 'The option id "none" is reserved.');

export const managedClassifyBatchSchema = z.object({
  source,
  options: z.array(z.object({ id: optionId, text: z.string().trim().min(1).max(120) }).strict()).min(2).max(6)
    .refine(options => new Set(options.map(option => option.id)).size === options.length, 'Option ids must be unique.')
    .refine(options => new Set(options.map(option => option.text)).size === options.length, 'Option texts must be unique.'),
  items: z.array(z.object({ id, text: z.string().min(1).max(1000) }).strict()).min(1).max(100)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Item ids must be unique.'),
}).strict();

export const managedRepoScanSchema = z.object({ url: z.string().min(1).max(300) }).strict();

/**
 * `https://github.com/<owner>/<repo>` with an optional `.git` suffix or trailing
 * slash, normalized to the bare form; null for every other shape (other hosts,
 * deeper paths, query, fragment, userinfo, ports or `http:`).
 */
export function normalizeManagedRepoUrl(value) {
  if (typeof value !== 'string') return null;
  const match = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(value);
  if (!match) return null;
  const [, owner, repo] = match;
  if (repo === '.' || repo === '..' || repo.endsWith('.git')) return null;
  return `https://github.com/${owner}/${repo}`;
}

const CALLER_SCHEMA_MAX_BYTES = 8192;
const CALLER_SCHEMA_MAX_DEPTH = 6;
// References could expand a small document beyond the caps; regular
// expressions from a caller could backtrack without bound.
const FORBIDDEN_CALLER_KEYWORDS = new Set(['$ref', '$defs', 'definitions', '$dynamicRef', '$anchor', 'pattern', 'patternProperties']);

function callerSchemaShapeError(schema) {
  const visit = (node, depth) => {
    if (Array.isArray(node)) {
      for (const entry of node) {
        const error = visit(entry, depth);
        if (error) return error;
      }
      return null;
    }
    if (node === null || typeof node !== 'object') return null;
    if (depth > CALLER_SCHEMA_MAX_DEPTH) return `nests deeper than ${CALLER_SCHEMA_MAX_DEPTH} levels`;
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_CALLER_KEYWORDS.has(key)) return `uses the unsupported keyword ${key}`;
      const error = visit(value, depth + 1);
      if (error) return error;
    }
    return null;
  };
  return visit(schema, 1);
}

/**
 * Compile a caller's JSON Schema into a validator, or return `{ error }`.
 * Bounded to CALLER_SCHEMA_MAX_BYTES serialized and CALLER_SCHEMA_MAX_DEPTH
 * object levels, with references and regular expressions refused.
 */
export function compileCallerSchema(schema, label) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return { error: `${label} must be a JSON Schema object.` };
  if (Buffer.byteLength(JSON.stringify(schema), 'utf8') > CALLER_SCHEMA_MAX_BYTES) return { error: `${label} exceeds ${CALLER_SCHEMA_MAX_BYTES} bytes.` };
  const shapeError = callerSchemaShapeError(schema);
  if (shapeError) return { error: `${label} ${shapeError}.` };
  try {
    return { validator: z.fromJSONSchema(schema) };
  } catch (error) {
    return { error: `${label} is not a supported JSON Schema: ${error.message}` };
  }
}

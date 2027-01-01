// Client presentation adapter mapping PortOS metrics slugs and status reason codes to plain-English copy.

import { formatCount } from '../../lib/formatters';
import { DRILL_LABELS, MODULE_LABELS, domainLabel } from '../meatspace/post/constants';

const EXTRA_LADDER_LABELS = {
  morse: 'Morse',
};

const BENCHMARK_PROTOCOL_LABELS = {
  'post-foundation-battery': 'Foundation battery',
};

const BENCHMARK_SCORER_LABELS = {
  'post-deterministic-v1': 'Deterministic scorer v1',
  'post-deterministic-v2': 'Deterministic scorer v2',
};

const UNAVAILABLE_REASON_DESCRIPTIONS = {
  'post-read-failed': 'the training history store could not be read',
  'post-progress-read-failed': 'progress data could not be loaded',
  'post-config-read-failed': 'brain training settings could not be loaded',
  'settings-read-failed': 'app settings could not be loaded',
  'review-schedule-read-failed': 'the review schedule store could not be read',
  'learn-cards-read-failed': 'the Learn cards store could not be read',
  'memory-items-read-failed': 'the memory items store could not be read',
  'morse-progress-read-failed': 'the Morse progress store could not be read',
  'ladder-progress-unavailable': 'difficulty ladder data is unavailable',
  'benchmark-series-unavailable': 'benchmark history is currently unavailable',
  'missing-local-day': 'the local date could not be determined',
  'historical-state-unavailable': 'historical records are unavailable',
  'deleted-history-unreconstructable': 'deleted history cannot be rebuilt',
  'post-cutoff-mutation': 'records changed after the report cutoff',
  'untracked-koch-level-history': 'earlier Koch level changes were not recorded',
  'timezone-read-failed': 'timezone settings could not be loaded',
  'post-funnel-read-failed': 'prompt funnel data could not be loaded',
  'reminder-config-read-failed': 'reminder settings could not be loaded',
  unknown: 'the underlying data is temporarily unavailable',
};

const PARTIAL_REASON_DESCRIPTIONS = {
  'truncated-review-history': 'older review history is truncated',
  'truncated-recall-history': 'older recall history is truncated',
  'historical-state-partial': 'some older history is incomplete',
  'deleted-history-unreconstructable': 'some deleted history cannot be rebuilt',
  'post-cutoff-mutation': 'some records changed after the report cutoff',
};

const DEFAULT_UNAVAILABLE_REASON = 'the underlying data is temporarily unavailable';
const DEFAULT_PARTIAL_REASON = 'some historical records are incomplete';

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

function humanizeSlug(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => (/^v\d+$/i.test(word) ? word.toLowerCase() : word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()))
    .join(' ');
}

function stripInternalPrefix(value) {
  return value.replace(/^post[-_\s]+/i, '');
}

export function formatDrillLabel(key) {
  if (typeof key !== 'string' || !key.trim()) return 'Unknown drill';
  return DRILL_LABELS[key] || EXTRA_LADDER_LABELS[key] || humanizeSlug(key);
}

export function formatDomainLabel(key) {
  if (typeof key !== 'string' || !key.trim()) return 'Unknown domain';
  const resolved = domainLabel(key);
  if (resolved !== key) return resolved;
  if (MODULE_LABELS[key]) return MODULE_LABELS[key];
  return humanizeSlug(key);
}

function formatProtocolLabel(protocolId, protocolVersion) {
  const versionSuffix = protocolVersion != null ? `v${protocolVersion}` : null;
  if (typeof protocolId === 'string' && protocolId.trim()) {
    const trimmed = protocolId.trim();
    const name = BENCHMARK_PROTOCOL_LABELS[trimmed] || humanizeSlug(stripInternalPrefix(trimmed)) || 'Benchmark protocol';
    return versionSuffix ? `${name} ${versionSuffix}` : name;
  }
  return versionSuffix ? `Protocol ${versionSuffix}` : null;
}

function formatScorerLabel(scorerVersion) {
  if (typeof scorerVersion !== 'string' || !scorerVersion.trim()) return null;
  const trimmed = scorerVersion.trim();
  if (BENCHMARK_SCORER_LABELS[trimmed]) return BENCHMARK_SCORER_LABELS[trimmed];
  const cleaned = humanizeSlug(stripInternalPrefix(trimmed));
  return cleaned ? `${cleaned} scorer` : null;
}

export function formatBenchmarkMetadata(benchmark) {
  if (!benchmark || typeof benchmark !== 'object') return '';
  return [
    formatProtocolLabel(benchmark.protocolId, benchmark.protocolVersion),
    formatScorerLabel(benchmark.scorerVersion),
  ].filter(Boolean).join(' · ');
}

export function formatUnavailableNotice({ subject, reason, reassurance }) {
  const key = typeof reason === 'string' ? reason.trim() : '';
  const detail = UNAVAILABLE_REASON_DESCRIPTIONS[key] || DEFAULT_UNAVAILABLE_REASON;
  const suffix = reassurance ? ` ${reassurance}` : '';
  return `${subject} could not be read — ${detail}.${suffix}`;
}

export function formatPartialNotice({
  subject,
  section,
  defaultReason,
  verb = 'is',
  reassurance = 'Missing history is not zero progress.',
}) {
  const key = typeof section?.reason === 'string' && section.reason.trim()
    ? section.reason.trim()
    : (typeof defaultReason === 'string' ? defaultReason.trim() : '');
  const detail = PARTIAL_REASON_DESCRIPTIONS[key] || DEFAULT_PARTIAL_REASON;
  const missingCount = isFiniteNumber(section?.unreconstructableCount) && section.unreconstructableCount > 0
    ? `${formatCount(section.unreconstructableCount)} older ${section.unreconstructableCount === 1 ? 'record' : 'records'} could not be rebuilt`
    : null;
  const countClause = missingCount ? ` (${missingCount})` : '';
  const suffix = reassurance ? ` ${reassurance}` : '';
  return `${subject} ${verb} partial — ${detail}${countClause}.${suffix}`;
}

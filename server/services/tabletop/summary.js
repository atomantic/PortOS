/**
 * Pure tabletop summary projection helpers shared by the PostgreSQL SQL reader and the file-backed store.
 */

import {
  TABLETOP_COMPONENT_KINDS, TABLETOP_FORMAT, TABLETOP_FORMATS, TABLETOP_ITEM_STATUS, TABLETOP_LIMITS as L,
} from '../../lib/tabletop/tabletopTemplates.js';

export const TABLETOP_ID_MAX_LEN = 89; // 'tabletop-' (9) + up to 80 chars
export const TABLETOP_ID_PATTERN = /^tabletop-[A-Za-z0-9-]{1,80}$/;
export const isValidTabletopId = (id) => typeof id === 'string' && TABLETOP_ID_PATTERN.test(id);

export const GALLERY_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.(?:png|jpe?g|webp)$/i;

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const isoOr = (v, fallback) => (typeof v === 'string' && v ? v : fallback);
const objects = (v) => (Array.isArray(v) ? v.filter((e) => e && typeof e === 'object') : []);
const intOrNull = (v, max) => (Number.isInteger(v) && v >= 1 && v <= max ? v : null);

/** Validate and normalize only the six scalar fields shown on a tabletop summary card. */
export function sanitizeTabletopHeader(raw) {
  if (!raw || typeof raw !== 'object' || !isValidTabletopId(raw.id)) return null;
  const name = str(raw.name, L.NAME_MAX);
  if (!name) return null;
  const now = new Date().toISOString();
  return {
    id: raw.id,
    name,
    format: TABLETOP_FORMATS.includes(raw.format) ? raw.format : TABLETOP_FORMAT.BOARD,
    pitch: str(raw.pitch, L.PITCH_MAX),
    createdAt: isoOr(raw.createdAt, now),
    updatedAt: isoOr(raw.updatedAt, now),
  };
}

/** Deterministic summary sort matching SQL `ORDER BY updated_at DESC, name ASC, id ASC`. */
export const compareTabletopSummaries = (a, b) =>
  b.updatedAt.localeCompare(a.updatedAt)
  || a.name.localeCompare(b.name)
  || a.id.localeCompare(b.id);

/** Convert a PostgreSQL projected summary row into a sanitized summary card with canonical key order. */
export function projectTabletopSummaryRow(row) {
  if (!row || typeof row !== 'object') return null;
  const header = sanitizeTabletopHeader(row.header);
  if (!header) return null;
  const byKind = {};
  for (const kind of TABLETOP_COMPONENT_KINDS) byKind[kind] = Number(row.byKind?.[kind]) || 0;
  return {
    ...header,
    completion: {
      components: row.components,
      approved: row.approved,
      withArt: row.withArt,
      pieces: row.pieces,
      byKind,
      sections: row.sections,
      sectionsApproved: row.sectionsApproved,
    },
  };
}

/**
 * Project a raw file-backed tabletop record into a summary card without running
 * full-record sanitization or Zod rules validation. Mirrors `sanitizeTabletopGame()`
 * + `tabletopCompletion()` and the PostgreSQL SQL projection.
 */
export function summarizeRawTabletopGame(raw) {
  const header = sanitizeTabletopHeader(raw);
  if (!header) return null;

  const byKind = {};
  for (const kind of TABLETOP_COMPONENT_KINDS) byKind[kind] = 0;

  let components = 0;
  let approved = 0;
  let withArt = 0;
  let pieces = 0;

  for (const entry of objects(raw.components)) {
    if (components >= L.COMPONENTS_MAX) break;
    if (typeof entry.id !== 'string' || !TABLETOP_COMPONENT_KINDS.includes(entry.kind)) continue;
    if (!str(entry.name, L.COMPONENT_NAME_MAX)) continue;

    components += 1;
    byKind[entry.kind] += 1;
    if (entry.status === TABLETOP_ITEM_STATUS.APPROVED) approved += 1;
    if (Array.isArray(entry.imageRefs) && entry.imageRefs.some((f) => typeof f === 'string' && GALLERY_FILENAME.test(f))) {
      withArt += 1;
    }
    pieces += intOrNull(entry.quantity, L.COMPONENT_QUANTITY_MAX) ?? 1;
  }

  let sections = 0;
  let sectionsApproved = 0;
  for (const entry of objects(raw.rulebook)) {
    if (sections >= L.SECTIONS_MAX) break;
    if (typeof entry.id !== 'string') continue;
    if (!str(entry.title, L.SECTION_TITLE_MAX)) continue;

    sections += 1;
    if (entry.status === TABLETOP_ITEM_STATUS.APPROVED) sectionsApproved += 1;
  }

  return {
    ...header,
    completion: {
      components,
      approved,
      withArt,
      pieces,
      byKind,
      sections,
      sectionsApproved,
    },
  };
}

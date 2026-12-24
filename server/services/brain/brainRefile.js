/**
 * Pure field mapping for filing a capture: captured fields to a destination
 * record, and a filed record back to those fields when the capture is moved.
 */

import {
  extractedPeopleSchema,
  extractedProjectSchema,
  extractedIdeaSchema,
  extractedAdminSchema,
  extractedMemorySchema
} from '../../lib/brainSchemas.js';
import { parseBareUrl } from '../../lib/bareUrl.js';
import { defaultLinkTitle } from '../../lib/repoLinkFields.js';

const DEFAULT_NEXT_ACTION = 'Define next action';

const DESTINATIONS = {
  people: {
    schema: extractedPeopleSchema,
    textKey: 'context',
    fields: (data, title) => ({
      name: data.name || title,
      context: data.context || '',
      followUps: data.followUps || [],
      lastTouched: data.lastTouched || null,
      tags: data.tags || []
    })
  },
  projects: {
    schema: extractedProjectSchema,
    textKey: 'notes',
    fields: (data, title) => ({
      name: data.name || title,
      status: data.status || 'active',
      nextAction: data.nextAction || DEFAULT_NEXT_ACTION,
      notes: data.notes || '',
      tags: data.tags || []
    })
  },
  ideas: {
    schema: extractedIdeaSchema,
    textKey: 'notes',
    fields: (data, title) => ({
      title: data.title || title,
      status: data.status === 'done' ? 'done' : 'active',
      oneLiner: data.oneLiner || title,
      notes: data.notes || '',
      tags: data.tags || []
    })
  },
  admin: {
    schema: extractedAdminSchema,
    textKey: 'notes',
    fields: (data, title) => ({
      title: data.title || title,
      status: data.status || 'open',
      dueDate: data.dueDate || null,
      nextAction: data.nextAction || null,
      notes: data.notes || ''
    })
  },
  memories: {
    schema: extractedMemorySchema,
    textKey: 'content',
    fields: (data, title) => ({
      title: data.title || title,
      content: data.content || '',
      mood: data.mood || null,
      tags: data.tags || []
    })
  }
};

/** The record that filing `extracted` under `destination` creates. */
export function recordFields(destination, extracted, title) {
  const target = DESTINATIONS[destination];
  if (!target) {
    throw new Error(`Unknown destination: ${destination}`);
  }
  // Validate and set defaults
  const validation = target.schema.safeParse(extracted);
  return target.fields(validation.success ? validation.data : extracted, title);
}

/**
 * `extracted` with the capture itself as the record's text, when that text would be empty and no other field holds all
 * of the capture: the classifier failed or was off, or it extracted for another destination.
 */
export function withCapturedText(destination, extracted, title, capturedText) {
  const text = capturedText?.trim();
  const textKey = DESTINATIONS[destination]?.textKey;
  if (!text || !textKey) return extracted;
  const record = recordFields(destination, extracted, title);
  if (record[textKey] || Object.values(record).some((value) => typeof value === 'string' && value.includes(text))) return extracted;
  return { ...extracted, [textKey]: text };
}

/** Whether a filed record of this destination can be read back. */
export const isRefileSource = (destination) => destination === 'links' || Object.hasOwn(DESTINATIONS, destination);

// Values a destination may lack a field for; the label heads the line they become.
const EXTRA_LABELS = {
  oneLiner: 'One-liner',
  followUps: 'Follow-ups',
  nextAction: 'Next action',
  dueDate: 'Due',
  mood: 'Mood',
  note: 'Note',
  tags: 'Tags'
};

const isBlank = (value) => value === undefined || value === null || value === ''
  || (Array.isArray(value) && value.length === 0);

const sameValue = (a, b) => (isBlank(a) && isBlank(b)) || JSON.stringify(a) === JSON.stringify(b);

function extraLine(key, value) {
  if (isBlank(value)) return null;
  const separator = key === 'tags' ? ', ' : '; ';
  return `${EXTRA_LABELS[key]}: ${Array.isArray(value) ? value.join(separator) : value}`;
}

/**
 * A bookmark is deleted by the move, so everything the user can have put on it
 * goes along. Its generated title and empty fields are left to the capture.
 */
function bookmarkFields(link, to, capturedText) {
  const accepts = recordFields(to, {}, '');
  const fields = {};
  const lines = [link.description];
  if (link.title && link.title !== defaultLinkTitle(link.url)) {
    fields.name = link.title;
    fields.title = link.title;
  }
  if (!isBlank(link.tags)) {
    if ('tags' in accepts) fields.tags = link.tags;
    else lines.push(extraLine('tags', link.tags));
  }
  lines.push(extraLine('note', link.note));
  // The URL is the record's title until the user's own title replaces it.
  if (fields.title || link.url !== parseBareUrl(capturedText)) lines.push(link.url);
  const text = lines.filter(Boolean).join('\n');
  if (text) fields[DESTINATIONS[to].textKey] = text;
  return fields;
}

/**
 * The fields of a filed record that override the captured ones when it moves
 * from `from` to `to`. Empty when the record still is what filing the capture
 * created, so an untouched record moves exactly as the capture alone would.
 * Once edited, its current values count, including cleared ones. `status` stays
 * behind: each destination has its own values.
 */
export function refileFields({ from, to, record, extracted, title, capturedText }) {
  if (from === 'links') return bookmarkFields(record, to, capturedText);

  const filed = recordFields(from, extracted ?? {}, title);
  const edited = Object.keys(filed).some(key => key !== 'status' && !sameValue(record[key], filed[key]));
  if (!edited) return {};

  const { textKey } = DESTINATIONS[from];
  const accepts = recordFields(to, {}, '');
  const fields = {};
  const lines = [record[textKey]];
  const name = record.name || record.title;
  if (name) {
    fields.name = name;
    fields.title = name;
  }

  for (const key of Object.keys(filed)) {
    if (key === textKey || ['name', 'title', 'status'].includes(key)) continue;
    const value = record[key];
    if (value === undefined) continue;
    // Filing placeholders, not text the user wrote.
    if (key === 'nextAction' && value === DEFAULT_NEXT_ACTION) continue;
    if (key === 'oneLiner' && value === name) continue;
    if (key in accepts) fields[key] = value;
    else if (Object.hasOwn(EXTRA_LABELS, key)) lines.push(extraLine(key, value));
  }

  fields[DESTINATIONS[to].textKey] = lines.filter(Boolean).join('\n');
  return fields;
}

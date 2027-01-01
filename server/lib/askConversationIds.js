// Canonical Ask conversation IDs, modes and source IDs shared by persistence, retrieval, erasure and request validation.

// Every kind Ask cites, and what a permanent delete of the record does to the
// copy saved in conversations: `erased` kinds are blanked by their delete path;
// `reversible` kinds can be restored, so their citations are kept (#25314).
export const ASK_SOURCE_KINDS = Object.freeze({
  memory: 'erased',
  'brain-note': 'erased',
  autobiography: 'erased',
  goal: 'erased',
  calendar: 'erased',
  catalog: 'reversible',
  research: 'erased',
});

/** The source id saved with a citation. `brain-note` and `catalog` record ids are `<subkind or type>:<id>`. */
export function askSourceId(kind, id) {
  if (!Object.hasOwn(ASK_SOURCE_KINDS, kind)) throw new Error(`Unknown Ask source kind: ${kind}`);
  return `${kind}:${id}`;
}

export const VALID_MODES = new Set(['ask', 'advise', 'draft']);

// Pad base36-ms to 9 chars (36^9 > 1e14, valid until year ~5100) so
// filename lexical order always matches chronological order — without
// padding, a digit rollover would make a newer id sort *before* an older
// one and the newest-first listing would silently flip. The hex suffix is
// the first 8 chars of a UUID. The regex is locked to those exact widths
// so non-canonical ids (which would land on disk with the wrong sort key)
// never pass validation at any layer.
const BASE36_TS_WIDTH = 9;

const HEX_SUFFIX_WIDTH = 8;

export const ID_RE = new RegExp(`^ask_[a-z0-9]{${BASE36_TS_WIDTH}}_[a-f0-9]{${HEX_SUFFIX_WIDTH}}$`);

export function formatAskId(timestamp, uuid) {
  return `ask_${timestamp.toString(36).padStart(BASE36_TS_WIDTH, '0')}_${uuid.slice(0, HEX_SUFFIX_WIDTH)}`;
}

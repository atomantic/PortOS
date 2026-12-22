/** Names each hosted video provider's clip option fields, and reads, writes and builds schemas from that one table. */

/** The clip options every hosted video provider is asked for, in table order. */
export const HOSTED_CLIP_OPTIONS = Object.freeze(['modelId', 'duration', 'resolution', 'generateAudio', 'seed']);

const fields = (row) => Object.freeze(Object.fromEntries(HOSTED_CLIP_OPTIONS.map((option) => [option, row[option] ?? null])));

/**
 * The request-body and stored-settings field for each provider's option; null
 * when the provider takes no such option. These names are a wire and storage
 * contract (Music Video settings persist and sync them), so they never change.
 */
export const HOSTED_CLIP_FIELDS = Object.freeze({
  fal: fields({ modelId: 'falModelId', duration: 'falDuration', resolution: 'falResolution', generateAudio: 'falGenerateAudio' }),
  runway: fields({ modelId: 'runwayModelId', duration: 'runwayDuration', resolution: 'runwayResolution', seed: 'runwaySeed' }),
  higgsfield: fields({ modelId: 'higgsfieldModelId', duration: 'higgsfieldDuration', resolution: 'higgsfieldResolution', generateAudio: 'higgsfieldGenerateAudio', seed: 'higgsfieldSeed' }),
  google: fields({ modelId: 'googleModelId', duration: 'googleDuration', resolution: 'googleResolution', generateAudio: 'googleGenerateAudio', seed: 'googleSeed' }),
  vivix: fields({ modelId: 'vivixModelId', duration: 'vivixDuration', resolution: 'vivixResolution', seed: 'vivixSeed' }),
  grok: fields({ duration: 'grokDuration' }),
});

/** The providers whose model is picked from a catalog. */
export const HOSTED_CLIP_BACKENDS = Object.freeze(Object.keys(HOSTED_CLIP_FIELDS).filter((backend) => HOSTED_CLIP_FIELDS[backend].modelId));

// Own entries only, so a name like 'constructor' or 'toString' is never a provider or option.
const rowOf = (backend) => (typeof backend === 'string' && Object.hasOwn(HOSTED_CLIP_FIELDS, backend) ? HOSTED_CLIP_FIELDS[backend] : null);
const fieldOf = (row, option) => (row && Object.hasOwn(row, option) ? row[option] : null);

/** The field `backend` names `option` with, or null. */
export const hostedClipField = (backend, option) => fieldOf(rowOf(backend), option);

/** The options a request body or stored settings name for `backend`; unset (null or absent) options are omitted. */
export function hostedClipRequest(backend, body) {
  const row = rowOf(backend);
  if (!row || !body) return {};
  return Object.fromEntries(HOSTED_CLIP_OPTIONS
    .filter((option) => row[option] && body[row[option]] != null)
    .map((option) => [option, body[row[option]]]));
}

/**
 * The provider-named fields for `options`. An undefined option is left out; null
 * is written, because a settings patch uses null to clear a stored option.
 */
export function hostedClipBodyFields(backend, options = {}) {
  const row = rowOf(backend);
  if (!row) throw new Error(`"${backend}" is not a hosted video provider`);
  const out = {};
  for (const [option, value] of Object.entries(options)) {
    if (value === undefined) continue;
    const field = fieldOf(row, option);
    if (!field) throw new Error(`${backend} takes no "${option}" clip option`);
    out[field] = value;
  }
  return out;
}

/**
 * The provider-named fields for the options that are set. An empty model, length
 * or size, and audio that is off, are left out so the provider's default applies.
 */
export function hostedClipSetFields(backend, { modelId, duration, resolution, generateAudio, seed } = {}) {
  const set = (value) => (value == null || value === '' ? undefined : value);
  return hostedClipBodyFields(backend, {
    modelId: modelId || undefined,
    duration: set(duration),
    resolution: resolution || undefined,
    generateAudio: generateAudio ? true : undefined,
    seed: set(seed),
  });
}

/**
 * Schemas for the fields `bounds` lists, keyed by field name. `bounds` maps a
 * provider to `{ [option]: arg }`; `builders[option](arg, field)` returns the
 * schema, so each caller keeps its own bounds and coercion per option kind.
 */
export function hostedClipFieldSchemas(builders, bounds) {
  return Object.fromEntries(Object.entries(bounds).flatMap(([backend, options]) => Object.entries(options).map(([option, arg]) => {
    const field = hostedClipField(backend, option);
    if (!field || !builders[option]) throw new Error(`No ${backend} "${option}" clip field schema`);
    return [field, builders[option](arg, field)];
  })));
}

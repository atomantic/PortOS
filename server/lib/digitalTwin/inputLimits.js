/**
 * Digital Twin input limits and the exact joins the analyzers send, shared by the request schemas, the services and the client counters.
 *
 * Pure leaf (no imports) so the browser can import it. The limit is counted on the joined text the model receives, separators included, so a request is refused for exactly the text that would otherwise have been cut.
 */

// Context budget for identity documents supplied to an analyzer.
export const MAX_TWIN_CONTENT_CHARS = 32_000;

export const MAX_ANALYSIS_INPUT_CHARS = 32_000;

/** Models one behavioral test run may cover: the request schema refuses more, so the picker stops there. */
export const MAX_MODELS_PER_TEST_RUN = 10;

/** Per-sample cap the request schemas apply before the joined limit is counted. */
export const MAX_WRITING_SAMPLE_CHARS = 20_000;

/**
 * Largest import file, in characters. Spotify cuts its history into files of about 10.5 million. The JSON body limit (55 MB)
 * leaves room for the escaped quotes.
 */
export const MAX_IMPORT_DATA_CHARS = 40_000_000;

/** Writing-sample analyzer join: what `analyzeWritingSamples` sends as `samples`. */
export const joinWritingSamples = (samples) =>
  samples.map((s, i) => `--- Sample ${i + 1} ---\n${s}`).join('\n\n');

/** Spoken-vs-written comparison join: what is sent as `writtenSamples` when the user supplies them. */
export const joinWrittenSamples = (samples) =>
  samples.map((s, i) => `--- Written Sample ${i + 1} ---\n${s}`).join('\n\n');

/** Refusal text naming the count and the limit. */
export const overAnalysisLimitMessage = (label, chars) =>
  `${label} is ${chars} characters, over the ${MAX_ANALYSIS_INPUT_CHARS}-character limit; shorten it`;

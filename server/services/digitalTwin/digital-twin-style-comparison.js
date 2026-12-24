/**
 * Digital Twin — Spoken-vs-Written Style Comparison (M34 P5)
 *
 * The first slice of "multi-modal personality capture": compare how the user
 * *speaks* (a pasted/transcribed transcript) against how they *write* (their
 * twin documents, or pasted writing samples) and surface the concrete style
 * differences — formality, verbosity, sentence length, directness, filler
 * words. Returns a suggested `communicationProfile` the user can adopt for
 * voice/spoken contexts.
 *
 * No live capture infra: speech arrives as text (a transcript the user pastes
 * or imports), so this needs no microphone, transcription service, or new
 * persistence. Self-contained — reuses the shared helpers and the existing
 * twin-document content loader only.
 */

import { getActiveProvider, getProviderById } from '../provider/providers.js';
import { buildPrompt } from '../promptService.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { isPlainObject } from '../../lib/objects.js';
import { EMOJI_USAGE_VALUES } from '../../lib/personaTraitBlend.js';
import { trimContextToBudget, assertContentFitsWindow } from '../../lib/contextBudget.js';
import { joinWrittenSamples } from '../../lib/digitalTwin/inputLimits.js';
import { callProviderAI } from './digital-twin-helpers.js';
import { getTwinContext } from './digital-twin-analysis.js';
import { MAX_TWIN_CONTENT_CHARS, MAX_ANALYSIS_INPUT_CHARS } from './digital-twin-constants.js';

const MIN_TRANSCRIPT_CHARS = 100;

/**
 * Compare a spoken transcript against written samples and surface style deltas.
 *
 * @param {object} input
 * @param {string} input.spokenTranscript - transcript of the user speaking
 * @param {string[]} [input.writtenSamples] - written samples; when omitted,
 *   falls back to the user's enabled twin documents
 * @param {string} input.providerId
 * @param {string} input.model
 */
export async function compareSpokenWrittenStyle({ spokenTranscript, writtenSamples, providerId, model, effort }) {
  if (!spokenTranscript || spokenTranscript.trim().length < MIN_TRANSCRIPT_CHARS) {
    return { error: `Spoken transcript must be at least ${MIN_TRANSCRIPT_CHARS} characters` };
  }

  // Use provided written samples, otherwise fall back to the twin's documents
  // so the comparison works even when the user only pastes a transcript.
  let written = Array.isArray(writtenSamples)
    ? writtenSamples.filter(s => typeof s === 'string' && s.trim().length > 0)
    : [];
  let writtenSource = 'provided';
  // null = no twin documents were involved (provided samples); never a fake "fits" context.
  let context = null;

  if (written.length === 0) {
    const { text: twinContent, ...twinContext } = await getTwinContext({ maxChars: MAX_TWIN_CONTENT_CHARS });
    context = twinContext;
    if (!twinContent || twinContent.trim().length < MIN_TRANSCRIPT_CHARS) {
      return {
        error: 'No written samples provided and not enough twin document content to compare against. Paste a writing sample or add documents first.'
      };
    }
    written = [twinContent];
    writtenSource = 'documents';
  }

  const combinedWritten = writtenSource === 'documents'
    ? trimContextToBudget(written[0], MAX_TWIN_CONTENT_CHARS)
    : assertContentFitsWindow(joinWrittenSamples(written), {
        contentMax: MAX_ANALYSIS_INPUT_CHARS,
        label: 'Written samples'
      });

  const boundedSpoken = assertContentFitsWindow(spokenTranscript.trim(), {
    contentMax: MAX_ANALYSIS_INPUT_CHARS,
    label: 'Spoken transcript'
  });

  const prompt = await buildPrompt('twin-spoken-written-compare', {
    spokenTranscript: boundedSpoken,
    writtenSamples: combinedWritten
  }).catch(() => null);

  if (!prompt) {
    return { error: 'Spoken-vs-written comparison prompt template not found' };
  }

  const provider = providerId ? await getProviderById(providerId) : await getActiveProvider();
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model || provider.defaultModel, prompt, { effort, allowModelCorrection: false });
  if (result.error || !result.text) {
    return { error: result.error || 'Failed to analyze spoken-vs-written style' };
  }

  return { ...parseStyleComparison(result.text, prompt), writtenSource, context };
}

// The page renders these values as React children, and Apply sends the suggested
// ones to updateTraitsInputSchema, which refuses the request for one wrong value.
const isTextOrNumber = (value) => typeof value === 'string' || typeof value === 'number';
const textOrNumber = (value) => (isTextOrNumber(value) ? value : undefined);
const textList = (value) => (Array.isArray(value) ? value.filter(isTextOrNumber) : undefined);

// 1 to 10, from a number or a text with one in it ("7", "7/10").
function scale(value) {
  const number = typeof value === 'string' ? parseFloat(value.match(/\d+(\.\d+)?/)?.[0]) : value;
  return typeof number === 'number' && !Number.isNaN(number)
    ? Math.min(10, Math.max(1, Math.round(number)))
    : undefined;
}

function emojiUsage(value) {
  const word = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const usage = word === 'occasionally' ? 'occasional' : word;
  return EMOJI_USAGE_VALUES.includes(usage) ? usage : undefined;
}

function preferredTone(value) {
  const tone = typeof value === 'string' ? value.trim() : '';
  return tone && tone.length <= 100 ? tone : undefined;
}

/** The usable values of `raw`, read field by field; null when there is none. */
function readFields(raw, readers) {
  if (!isPlainObject(raw)) return null;
  const entries = Object.entries(readers)
    .map(([key, read]) => [key, read(raw[key])])
    .filter(([, value]) => value !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

const PROFILE_FIELDS = {
  formality: scale,
  verbosity: scale,
  avgSentenceLength: textOrNumber,
  directness: scale,
  fillerWords: (value) => textOrNumber(textList(value)?.join(', ') ?? value),
  distinctiveMarkers: textList,
};
const DIFFERENCE_FIELDS = { dimension: textOrNumber, spoken: textOrNumber, written: textOrNumber, note: textOrNumber };
const SUGGESTED_FIELDS = { formality: scale, verbosity: scale, emojiUsage, preferredTone };

/**
 * Parse the LLM comparison response into a normalized shape. Tolerates a raw
 * JSON object or a ```json fenced block (same convention as the other twin
 * analyzers). A value in the wrong form is corrected or left out. Arrays
 * default to [] and objects without a usable value to null.
 */
export function parseStyleComparison(response, promptToStrip = '') {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  if (typeof source === 'string' && /^\s*(?:```(?:json)?\s*)?\[/.test(source)) {
    return { error: 'Failed to parse comparison response - invalid JSON', rawResponse: response };
  }
  const result = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value)
      && ['spokenProfile', 'writtenProfile', 'differences', 'summary', 'suggestedCommunicationProfile']
        .some((key) => key in value),
  });
  const parsed = result.value;
  if (parsed === undefined && !/[{[]/.test(source || '')) {
    return { error: 'Failed to parse comparison response - no JSON found', rawResponse: response };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Failed to parse comparison response - invalid JSON', rawResponse: response };
  }

  return {
    spokenProfile: readFields(parsed.spokenProfile, PROFILE_FIELDS),
    writtenProfile: readFields(parsed.writtenProfile, PROFILE_FIELDS),
    differences: (Array.isArray(parsed.differences) ? parsed.differences : [])
      .map((difference) => readFields(difference, DIFFERENCE_FIELDS))
      .filter(Boolean),
    summary: typeof parsed.summary === 'string' ? parsed.summary : '',
    suggestedCommunicationProfile: readFields(parsed.suggestedCommunicationProfile, SUGGESTED_FIELDS)
  };
}

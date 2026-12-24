export { ENRICHMENT_CATEGORIES, SCALE_QUESTIONS, CATEGORY_DIMENSIONS, DIMENSION_LABELS, answerCountsByDimension } from '../../lib/digitalTwin/enrichmentQuestions.js';

export const SCALE_WEIGHT = 0.3;
export const CONFIDENCE_BOOST = 0.15;

// Character budgets for metered LLM analysis payloads so mature twins and large
// pasted inputs stay bounded for local 8k–32k context windows.
export { MAX_ANALYSIS_INPUT_CHARS, MAX_TWIN_CONTENT_CHARS } from '../../lib/digitalTwin/inputLimits.js';

const LABELS = { prompt: 'prompt', negativePrompt: 'negative prompt', rationale: 'rationale', changes: 'change notes' };

/** Readable labels for the shortened fields a caller actually applies or shows; fields it never surfaces are not worth a warning. */
export function shortenedLabels(truncatedFields, visibleFields) {
  return (truncatedFields ?? []).filter((field) => visibleFields.includes(field)).map((field) => LABELS[field] ?? field);
}

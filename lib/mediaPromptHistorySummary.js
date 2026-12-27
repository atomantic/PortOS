/** List views need text previews, not every full examination payload. */
export const MEDIA_PROMPT_PREVIEW_LIMIT = 420;

function preview(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.length > MEDIA_PROMPT_PREVIEW_LIMIT
    ? `${value.slice(0, MEDIA_PROMPT_PREVIEW_LIMIT).trimEnd()}…`
    : value;
}

export function summarizeMediaPromptExamination({ id, createdAt, source, result }) {
  return {
    id, createdAt, source,
    imagePromptPreview: preview(result?.imagePrompt),
    videoPromptPreview: preview(result?.videoPrompt),
  };
}

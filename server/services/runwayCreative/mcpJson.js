const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);

export const textBlocks = result => Array.isArray(result?.content)
  ? result.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text)
  : [];

/** Read data from a Creative MCP reply, optionally recognizing labeled text fields inline. */
export function extractMcpJson(result, readText) {
  const structured = result?.structuredContent;
  if (isRecord(structured) && Object.keys(structured).length) return structured;
  for (const text of textBlocks(result)) {
    try {
      const parsed = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
    } catch { /* Some replies use plain text. */ }
    const fields = readText?.(text);
    if (fields) return fields;
  }
  return null;
}

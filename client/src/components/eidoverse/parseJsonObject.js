/**
 * Parse one JSON textarea. Returns a `{ value }` OR an `{ error }` — never a
 * bare `null`, because `null` and `{}` are both legitimate parses and
 * collapsing "did not parse" into one of them would submit the wrong body.
 */
export function parseJsonObject(text, label) {
  const trimmed = text.trim();
  if (!trimmed) return { value: {} };
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (reason) {
    return { error: `${label} is not valid JSON: ${reason.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: `${label} must be a JSON object.` };
  return { value: parsed };
}

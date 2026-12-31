/**
 * Maps structured server validation errors (`err.context.details`) into
 * per-field messages for known form fields and a single form-level fallback.
 */
export function mapHealthValidationErrors(err, fields, fallbackMessage = 'Failed to save entry') {
  const allowedFields = fields instanceof Set ? fields : new Set(fields);
  const fieldErrors = {};
  const details = err?.context?.details;
  let formError = null;
  if (Array.isArray(details) && details.length > 0) {
    for (const detail of details) {
      const key = detail?.path;
      const msg = detail?.message;
      if (!msg) continue;
      if (key && allowedFields.has(key)) {
        if (!fieldErrors[key]) fieldErrors[key] = msg;
      } else if (!formError) {
        formError = msg;
      }
    }
  }
  if (Object.keys(fieldErrors).length === 0 && !formError) {
    formError = err?.message || fallbackMessage;
  }
  return { fieldErrors, formError };
}

/**
 * Parses an optional numeric input string: empty/nullish becomes `undefined`,
 * finite numbers become numbers, and non-numeric strings pass through untouched
 * so server schema validation can report the field error.
 */
export function parseOptionalNumber(v) {
  if (v === '' || v == null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : v;
}

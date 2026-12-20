// A delete-branch call answers 200 with a per-target `results` map even when a
// target was refused ('failed: ...' / 'retained: ...'), so the toast severity
// must come from the values, not from the request resolving.
const REFUSED = /^(failed|retained):/;

/** @returns {'success' | 'partial' | 'error'} */
export function branchDeleteOutcome(results) {
  const values = Object.values(results || {});
  const refused = values.filter(v => REFUSED.test(v)).length;
  if (refused === 0) return 'success';
  const deleted = values.filter(v => v === 'deleted').length;
  return deleted > 0 ? 'partial' : 'error';
}

// Numeric clamps shared by the pipeline judges when sanitizing LLM scores.

// Integer clamp to [min, max]; non-finite input yields `fallback`.
export const clampNum = (v, min, max, fallback = 0) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
};

// 0..10 score clamp rounded to two decimals; non-finite input yields `fallback`.
export const clampScore = (v, fallback = 0) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(10, Math.round(n * 100) / 100));
};

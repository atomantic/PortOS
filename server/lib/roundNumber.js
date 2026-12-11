// Millisecond-precision rounding for second-valued timings (`round3`), one definition for server services and client views.
//
// Pure and dependency-free so the browser bundle can import it. `Math.round(n * 1000) / 1000` is deliberately not `Number(n.toFixed(3))`: the two differ for ties and for non-finite or non-number input, so call sites that need the `toFixed` behaviour keep their own.

/** Round to three decimal places with `Math.round` (half rounds up); `NaN` and non-numbers pass through `Math.round` as `NaN`. */
export const round3 = (n) => Math.round(n * 1000) / 1000;

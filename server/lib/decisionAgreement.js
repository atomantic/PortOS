/**
 * Pure rules for the decision classifiers' agreement counters: the counter row for one result, its margin bin and the floor the bins support.
 *
 * A row compares the engine's LEADING option with the chat model's answer. On a
 * verdict the leader is `value`. On an abstention it is `leading`, which only a
 * measuring run carries (`services/decisionEngines.js`): that is how the low
 * margin bins fill in shadow mode while no caller that acts on a result can read
 * a below-floor leader as an answer. The verdict totals (`compared`, `agreed`)
 * count verdicts only; the bins count every comparison.
 *
 * A margin is binned where the row is made and dropped there: a row carries the
 * bin's index, and the counters file keeps integer counts, never a margin.
 */

export const AGREEMENT_BIN_COUNT = 10;

/** The lower edge of each bin: 0, 0.1, … 0.9. `3 / 10` is the same double as `0.3`, so a bin edge compares like a floor. */
export const AGREEMENT_BIN_EDGES = Object.freeze(Array.from({ length: AGREEMENT_BIN_COUNT }, (_, index) => index / AGREEMENT_BIN_COUNT));

/** A floor is suggested only where cumulative agreement is at least this percentage… */
export const SUGGESTION_MIN_AGREEMENT_PERCENT = 95;
/** …over at least this many compared observations. */
export const SUGGESTION_MIN_COMPARED = 50;

export const emptyAgreementBins = () => AGREEMENT_BIN_EDGES.map(() => ({ compared: 0, agreed: 0 }));

/** The bin a margin falls in (0.9–1.0 includes 1.0), or null for anything that is not a margin. */
export function agreementBinIndex(margin) {
  if (typeof margin !== 'number' || !(margin >= 0 && margin <= 1)) return null;
  return AGREEMENT_BIN_EDGES.findLastIndex((edge) => margin >= edge);
}

const count = (value) => (Number.isInteger(value) && value > 0 ? value : 0);

/** Stored bins as ten `{ compared, agreed }` integer pairs. A missing or malformed list reads as empty bins. */
export function readAgreementBins(raw) {
  if (!Array.isArray(raw) || raw.length !== AGREEMENT_BIN_COUNT) return emptyAgreementBins();
  return raw.map((bin) => {
    const compared = count(bin?.compared);
    return { compared, agreed: Math.min(count(bin?.agreed), compared) };
  });
}

/**
 * The lowest bin edge from which cumulative agreement at and above it is at least 95% over at least 50 compared
 * observations, raised to `shippedFloor`; null when no edge qualifies. Nothing here can lower a shipped floor.
 *
 * Only the edge of a bin with comparisons of its own qualifies: an empty bin holds no evidence that margins there
 * agree, so the edge below it would be a guess.
 */
export function suggestMinMargin(bins, shippedFloor = 0) {
  let compared = 0;
  let agreed = 0;
  let lowest = null;
  for (let index = AGREEMENT_BIN_COUNT - 1; index >= 0; index -= 1) {
    const bin = bins[index] ?? { compared: 0, agreed: 0 };
    compared += bin.compared;
    agreed += bin.agreed;
    // Integer arithmetic: `0.95 * compared` would round.
    const qualifies = compared >= SUGGESTION_MIN_COMPARED && agreed * 100 >= SUGGESTION_MIN_AGREEMENT_PERCENT * compared;
    if (bin.compared > 0 && qualifies) lowest = AGREEMENT_BIN_EDGES[index];
  }
  return lowest === null ? null : Math.max(lowest, shippedFloor);
}

/**
 * The counter row for one classifier result (`jevRouter.runJevDecision`'s shape): ids, a flag and integers only.
 * `chatValue` is the chat model's answer for the decision, or null when it gave none. The row is compared only
 * when both sides have an option, and then names the margin's `bin`.
 */
export function decisionObservation(decisionId, result, chatValue = null) {
  const leader = result?.kind === 'decided' ? result.value : result?.leading;
  const compared = chatValue !== null && chatValue !== undefined && leader !== null && leader !== undefined;
  const bin = compared ? agreementBinIndex(result.margin) : null;
  return {
    decisionId,
    kind: result?.kind,
    ...(result?.engine ? { engine: result.engine } : {}),
    ...(compared ? { agreed: leader === chatValue } : {}),
    ...(bin === null ? {} : { bin }),
  };
}

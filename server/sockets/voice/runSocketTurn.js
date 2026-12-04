// The one place the voice socket handlers call the pipeline's `runTurn`.
//
// The widget turn, the realtime delegate and the FaceTime call host differ only
// in how pipeline events map onto the socket and in where history lives; the
// abort, emit-after-abort guard, superseded-turn check and history recording
// are shared so a turn can never be recorded by one path and dropped by another.

/**
 * @param {object}   opts
 * @param {object}  [opts.owner]       Holder of `ctrl`. When given, the previous turn is aborted and this turn's controller stored on it, so a newer turn supersedes an older one.
 * @param {AbortSignal} [opts.signal]  Externally owned signal (used when `owner` is absent).
 * @param {Array}    opts.history      History handed to the model for this turn.
 * @param {Function} opts.pushHistory  (role, content) — records one side of the turn.
 * @param {Function} opts.mapEmit      (event, data, signal) — receives pipeline events not yet aborted.
 * @param {object}   opts.runTurnArgs  Extra arguments forwarded to `runTurn`, or a thunk building them (evaluated inside the error boundary).
 * @param {Function}[opts.onError]     (err, signal) — omitted: errors propagate.
 * @param {Function}[opts.shouldRecord] (result) => boolean — skip history for this turn.
 * @param {Function}[opts.onComplete]  (result) — runs for a turn that finished un-aborted and un-superseded.
 * @param {string}  [opts.userText]    Recorded as the user side instead of `userContent || transcript`.
 * @returns {Promise<object|null>} runTurn's result, or null when the turn was aborted or superseded.
 */
export const runSocketTurn = async ({
  owner, signal: externalSignal, history, pushHistory, mapEmit, runTurnArgs, onError, shouldRecord, onComplete, userText,
}) => {
  let signal = externalSignal;
  if (owner) {
    owner.ctrl?.abort();
    owner.ctrl = new AbortController();
    signal = owner.ctrl.signal;
  }
  if (!signal || signal.aborted) return null;
  const superseded = () => signal.aborted || (owner ? owner.ctrl?.signal !== signal : false);

  try {
    const { runTurn } = await import('../../services/voice/pipeline.js');
    const result = await runTurn({
      ...(typeof runTurnArgs === 'function' ? runTurnArgs() : runTurnArgs),
      history,
      signal,
      emit: (event, data) => {
        if (signal.aborted) return;
        mapEmit(event, data, signal);
      },
    });
    // An interrupted or superseded turn must not re-enter context.
    if (superseded()) return null;
    if (!shouldRecord || shouldRecord(result)) {
      // userContent carries the descriptions of any images shown this turn,
      // so later turns can still talk about them.
      pushHistory('user', userText ?? (result.userContent || result.transcript));
      pushHistory('assistant', result.reply);
    }
    onComplete?.(result);
    return result;
  } catch (err) {
    if (signal.aborted) return null;
    if (!onError) throw err;
    onError(err, signal);
    return null;
  }
};

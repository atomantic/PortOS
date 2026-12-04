// Whether a TTS engine can change speech speed, read from the `capabilities.rate` flag that
// /api/voice/engines publishes. Used to disable speed controls with a reason instead of letting a
// non-1.0 rate fail every sentence.

export const TTS_RATE_UNSUPPORTED_REASON = 'This voice engine cannot change speech speed.';

// Returns the one-line reason when the configured engine cannot change rate, else null.
// An unlisted engine (registry not loaded yet) leaves the control enabled.
export const ttsRateDisabledReason = (engines, engineId) => {
  const meta = (Array.isArray(engines) ? engines : []).find((item) => (
    item.id === engineId || item.aliases?.includes(engineId)
  ));
  return meta?.capabilities?.rate === false ? TTS_RATE_UNSUPPORTED_REASON : null;
};

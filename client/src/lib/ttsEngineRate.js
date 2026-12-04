// Whether a TTS engine can change speech speed, from the `capabilities.rate` flag of /api/voice/engines.

export const TTS_RATE_UNSUPPORTED_REASON = 'This voice engine cannot change speech speed.';

// Returns the one-line reason when the configured engine cannot change rate, else null.
// An unlisted engine (registry not loaded yet) leaves the control enabled.
export const ttsRateDisabledReason = (engines, engineId) => {
  const meta = (Array.isArray(engines) ? engines : []).find((item) => (
    item.id === engineId || item.aliases?.includes(engineId)
  ));
  return meta?.capabilities?.rate === false ? TTS_RATE_UNSUPPORTED_REASON : null;
};

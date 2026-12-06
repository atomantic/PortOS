/**
 * Shared route helpers for the `/api/music-video` domain sub-routers.
 */

// The shot, look and cleanup reads plan the render, whose performance-take
// review decodes the song master with ffmpeg; only a caller with host control
// starts that decode (#13156). Others get the plan with the take unchecked.
let authGateModule;
export const planOptions = async (req) => {
  const { requestHasHostControl } = await (authGateModule ??= import('../../services/authGate.js'));
  return { decode: requestHasHostControl(req) };
};

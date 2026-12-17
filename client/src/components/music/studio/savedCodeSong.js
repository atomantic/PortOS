import { getTrack } from '../../../services/apiTracks.js';

// Legacy Walzer songs use the same song API as PortOS Synth.
export const currentCodeLanguage = (language) => language === 'walzer' ? 'synth' : language;

export function savedCodeSongPath(language, trackId, renderId) {
  const segments = [currentCodeLanguage(language) || 'synth', trackId, renderId];
  return `/music/daw/code/${segments.map(encodeURIComponent).join('/')}`;
}

export async function loadSavedCodeSong(trackId, renderId, options) {
  const track = await getTrack(trackId, options);
  const take = track.renders?.find((render) => render?.id === renderId);
  if (!take) throw new Error('This take could not be found.');
  const { source, language, seed, settings } = take.codeProvenance || {};
  if (typeof source !== 'string' || !source.trim()) return null;
  return { trackId, renderId, title: track.title, code: source, language, ...(language === 'supercollider' ? { seed, durationSec: settings?.durationSec, tempoBpm: settings?.tempoBpm } : {}) };
}

/** The audio sources Film offers for each soundtrack role, and how a take's origin reads. */
import { formatCount } from '../../../lib/formatters.js';

const SPOKEN = ['dialogue', 'voiceover'];
const PLAYED = ['master', 'score', 'effects'];
const EVERY = [...SPOKEN, ...PLAYED];

const SOURCES = [
  { id: 'microphone', label: 'Microphone', roles: EVERY },
  { id: 'file', label: 'Audio file', roles: EVERY },
  { id: 'library', label: 'Audio library', roles: EVERY },
  { id: 'voice', label: 'Local voice', roles: SPOKEN },
  { id: 'elevenlabs', label: 'ElevenLabs (your account)', roles: SPOKEN },
  { id: 'runway', label: 'Runway Creative (workspace credits)', roles: [...SPOKEN, 'score', 'effects'] },
  { id: 'music', label: 'Music models (local or Gemini)', roles: PLAYED },
  { id: 'suno', label: 'Suno (your account)', roles: ['master', 'score'] },
  { id: 'synth', label: 'PortOS Synth', roles: PLAYED },
  { id: 'supercollider', label: 'SuperCollider', roles: PLAYED },
];
export const filmAudioSources = (role) => SOURCES.filter((source) => source.roles.includes(role));

const ORIGINS = { microphone: 'Recorded', file: 'Imported', library: 'Library', generated: 'Generated', synth: 'PortOS Synth', supercollider: 'SuperCollider' };

/** One line naming a take: where it came from, what made it and how long it plays. */
export function describeTake({ origin, generation, runwayCue, durationSec }) {
  const made = generation ? `${generation.provider} · ${generation.model}` : runwayCue ? `Runway Creative · ${runwayCue.model}` : ORIGINS[origin];
  return [made, durationSec ? `${formatCount(durationSec, { maximumFractionDigits: 1 })} s` : null].filter(Boolean).join(' · ');
}

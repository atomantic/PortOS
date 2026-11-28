// Keep this picker projection in sync with server/lib/launchVideoTones.js.
export const LAUNCH_VIDEO_TONE_OPTIONS = [
  { id: 'default', label: 'Default', description: 'Let the agent pick the tone that best fits the app’s audience.' },
  { id: 'polished', label: 'Polished', description: 'Measured pacing, precise UI motion and cuts that connect related actions.' },
  { id: 'deadpan', label: 'Deadpan', description: 'Static holds and abrupt cuts let the product speak for itself.' },
  { id: 'cinematic', label: 'Cinematic', description: 'Longer holds, weighty movement and occasional dissolves.' },
  { id: 'parody', label: 'Parody', description: 'Overplay familiar launch-video moves for a deliberate comic payoff.' },
  { id: 'technical', label: 'Technical', description: 'Quick, legible beats expose inputs, processing and results.' },
  { id: 'playful', label: 'Playful', description: 'Bouncy reveals and quick pacing make the interaction feel lively.' },
  { id: 'editorial', label: 'Editorial', description: 'Deliberate pacing and line-by-line reveals give the copy room to land.' },
  { id: 'hype', label: 'Hype', description: 'Rapid beats, punchy impacts and speed changes build momentum.' },
];

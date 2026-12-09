/**
 * AudioDeck — the studio deck playing one rendered audio file (a server
 * render's preview): transport with seek, spectrum, and the file's waveform.
 */

import StudioDeck from './StudioDeck';
import useAudioDeck from './useAudioDeck';

export default function AudioDeck({ url, label, laneName = 'mix', engineInfo = '' }) {
  const deck = useAudioDeck(url, { laneName });
  return (
    <div role="group" aria-label={label} className="grid gap-3">
      <StudioDeck
        timeline={deck.timeline}
        playing={deck.playing}
        paused={deck.paused}
        error={deck.error}
        controls={deck.controls}
        engineInfo={engineInfo}
      />
    </div>
  );
}

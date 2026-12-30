// Render only a preview WAV. Saving uses the same bytes the director heard.
import { processVoiceover } from '../../lib/voiceoverAudio.js';

self.onmessage = ({ data }) => {
  try {
    const result = processVoiceover(data);
    self.postMessage(result, [result.wav]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};

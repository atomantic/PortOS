// Keep whole-take voice processing off the transport and UI thread.

import { renderVoiceSample } from '../../../lib/voiceSampleDsp.js';

self.onmessage = ({ data }) => {
  try {
    const result = renderVoiceSample(data);
    self.postMessage(result, [result.samples.buffer]);
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};

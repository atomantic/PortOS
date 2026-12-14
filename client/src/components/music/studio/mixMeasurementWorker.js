import { measureMix } from './mixMeasurements';

self.onmessage = ({ data }) => {
  const { left, right, spectrumOnly } = data;
  self.postMessage(measureMix(left, right, spectrumOnly));
};

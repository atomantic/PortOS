import { measureMix } from './mixMeasurements';

self.onmessage = ({ data }) => {
  const { left, right } = data;
  self.postMessage(measureMix(left, right));
};

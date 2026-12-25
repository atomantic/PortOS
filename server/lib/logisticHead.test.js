import { describe, expect, it } from 'vitest';
import {
  fitStandardizer, fitTemperature, LOGISTIC_HEAD_TRAINING, logisticRegressionSteps, logitsOf, predictLogisticHead, softmax, standardize,
} from './logisticHead.js';

// Two separable clusters and a minority third, in three dimensions.
const rows = [
  ...Array.from({ length: 12 }, (_, i) => ({ vector: [1 + (i % 3) * 0.1, 0, 0.2], label: 0 })),
  ...Array.from({ length: 12 }, (_, i) => ({ vector: [0, 1 + (i % 4) * 0.1, 0.1], label: 1 })),
  ...Array.from({ length: 3 }, (_, i) => ({ vector: [0, 0, 1 + i * 0.1], label: 2 })),
];

const train = () => {
  const standardizer = fitStandardizer(rows.map((row) => row.vector));
  const features = rows.map((row) => standardize(standardizer, row.vector));
  const steps = logisticRegressionSteps({ features, labels: rows.map((row) => row.label), classes: 3, ...LOGISTIC_HEAD_TRAINING });
  let next = steps.next();
  while (!next.done) next = steps.next();
  return { standardizer, features, ...next.value };
};

describe('logistic head', () => {
  it('gives the same weights for the same rows, and separates the classes, the minority one included', () => {
    const first = train();
    expect(train()).toEqual(first);
    const head = { ...first, temperature: 1 };
    for (const row of rows) {
      const probabilities = predictLogisticHead(head, row.vector);
      expect(probabilities.indexOf(Math.max(...probabilities))).toBe(row.label);
      expect(probabilities.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1, 10);
    }
  });

  it('fits a temperature that softens overconfident logits and never changes the leader', () => {
    // Logits that are always confident but right only half the time.
    const logitRows = Array.from({ length: 20 }, () => [8, 0]);
    const labels = Array.from({ length: 20 }, (_, i) => i % 2);
    const temperature = fitTemperature(logitRows, labels);
    expect(temperature).toBeGreaterThan(5);
    const [p0, p1] = softmax(logitRows[0], temperature);
    expect(p0).toBeGreaterThan(p1);
    expect(p0 - p1).toBeLessThan(0.3);
    expect(fitTemperature([], [])).toBe(1);
  });

  it('keeps a zero-spread dimension finite', () => {
    const standardizer = fitStandardizer([[1, 5], [3, 5]]);
    expect(standardize(standardizer, [2, 5]).every(Number.isFinite)).toBe(true);
    expect(logitsOf({ weights: [[1, 1], [0, 0]], bias: [0, 0] }, standardize(standardizer, [2, 5])).every(Number.isFinite)).toBe(true);
  });
});

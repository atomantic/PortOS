/**
 * Deterministic multinomial logistic regression with a fitted softmax temperature, over fixed feature vectors, in plain JavaScript.
 *
 * Built for the embedding head (`lib/embeddingHead.js`): a few hundred labelled
 * premises, a few hundred dimensions, a handful of options. No dependency and no
 * randomness: weights start at zero, every step is full batch with a fixed
 * iteration count, and the temperature comes from a fixed bracketed search, so the
 * same rows give the same head on any machine.
 *
 * Features are standardized per dimension with the training rows' mean and spread,
 * which the head stores, so one learning rate suits any embeddings model. Classes
 * are weighted by inverse frequency, as the Jev head trainer weights its labels: a
 * corpus where one option dominates must not teach the head to say only that.
 *
 * Pure: no I/O.
 */

/** Fixed training settings. Chosen before any measurement and never tuned on a held-out split. */
export const LOGISTIC_HEAD_TRAINING = Object.freeze({ iterations: 400, learningRate: 0.05, l2: 0.01 });

// Adam's constants, as published.
const BETA1 = 0.9;
const BETA2 = 0.999;
const EPSILON = 1e-8;
// A dimension with no spread in the training rows carries no signal; this keeps it from dividing by zero.
const MIN_SCALE = 1e-6;
// Temperatures searched, as a natural log: about 0.05 to 20.
const LOG_T_RANGE = [-3, 3];
const TEMPERATURE_STEPS = 60;

/** Per-dimension mean and spread of the rows, for `standardize`. */
export function fitStandardizer(vectors) {
  const dimensions = vectors[0].length;
  const mean = new Array(dimensions).fill(0);
  const scale = new Array(dimensions).fill(0);
  for (const vector of vectors) for (let d = 0; d < dimensions; d += 1) mean[d] += vector[d] / vectors.length;
  for (const vector of vectors) for (let d = 0; d < dimensions; d += 1) scale[d] += (vector[d] - mean[d]) ** 2 / vectors.length;
  return { mean, scale: scale.map((variance) => Math.max(Math.sqrt(variance), MIN_SCALE)) };
}

export const standardize = ({ mean, scale }, vector) => vector.map((value, d) => (value - mean[d]) / scale[d]);

/** Raw logits, one per class, for one standardized vector. */
export function logitsOf({ weights, bias }, features) {
  return weights.map((row, k) => {
    let sum = bias[k];
    for (let d = 0; d < features.length; d += 1) sum += row[d] * features[d];
    return sum;
  });
}

/** Softmax at a temperature. Shifted by the largest logit, so no exponent overflows. */
export function softmax(logits, temperature = 1) {
  const scaled = logits.map((logit) => logit / temperature);
  const top = Math.max(...scaled);
  const exps = scaled.map((value) => Math.exp(value - top));
  const total = exps.reduce((sum, value) => sum + value, 0);
  return exps.map((value) => value / total);
}

/**
 * Fit weights and biases on standardized `features` (rows) with class `labels` in
 * `[0, classes)`. Full-batch Adam from zero weights, `iterations` steps, L2 on the
 * weights only. A class with no row gets no weight toward it.
 *
 * A generator that yields after each step and returns `{ weights, bias }`, so a
 * server can give the event loop back between steps and stop on a cancel;
 * `fitLogisticRegression` runs it to the end.
 */
export function* logisticRegressionSteps({ features, labels, classes, iterations, learningRate, l2 }) {
  const rows = features.length;
  const dimensions = features[0].length;
  const counts = new Array(classes).fill(0);
  for (const label of labels) counts[label] += 1;
  // Inverse-frequency weights, scaled so they average one over the rows.
  const classWeight = counts.map((count) => (count > 0 ? rows / (classes * count) : 0));
  const weights = Array.from({ length: classes }, () => new Float64Array(dimensions));
  const bias = new Float64Array(classes);
  const moments = Array.from({ length: classes }, () => ({ m: new Float64Array(dimensions + 1), v: new Float64Array(dimensions + 1) }));
  const gradient = Array.from({ length: classes }, () => new Float64Array(dimensions + 1));

  for (let step = 1; step <= iterations; step += 1) {
    for (const row of gradient) row.fill(0);
    for (let i = 0; i < rows; i += 1) {
      const x = features[i];
      const probabilities = softmax(logitsOf({ weights, bias }, x));
      const w = classWeight[labels[i]] / rows;
      for (let k = 0; k < classes; k += 1) {
        const error = w * (probabilities[k] - (labels[i] === k ? 1 : 0));
        const g = gradient[k];
        for (let d = 0; d < dimensions; d += 1) g[d] += error * x[d];
        g[dimensions] += error;
      }
    }
    const correction1 = 1 - BETA1 ** step;
    const correction2 = 1 - BETA2 ** step;
    for (let k = 0; k < classes; k += 1) {
      const g = gradient[k];
      const { m, v } = moments[k];
      for (let d = 0; d <= dimensions; d += 1) {
        const value = d < dimensions ? g[d] + l2 * weights[k][d] : g[d];
        m[d] = BETA1 * m[d] + (1 - BETA1) * value;
        v[d] = BETA2 * v[d] + (1 - BETA2) * value * value;
        const update = learningRate * (m[d] / correction1) / (Math.sqrt(v[d] / correction2) + EPSILON);
        if (d < dimensions) weights[k][d] -= update;
        else bias[k] -= update;
      }
    }
    yield step;
  }
  return { weights: weights.map((row) => Array.from(row)), bias: Array.from(bias) };
}

export function fitLogisticRegression(params) {
  const steps = logisticRegressionSteps(params);
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

const negativeLogLikelihood = (logitRows, labels, temperature) => logitRows
  .reduce((sum, logits, i) => sum - Math.log(Math.max(softmax(logits, temperature)[labels[i]], 1e-12)), 0);

/**
 * The softmax temperature that minimizes the negative log-likelihood of `labels`
 * given `logitRows`, by golden-section search over the log temperature. One is
 * returned for no rows. A temperature never changes which option leads, only the
 * margin by which it leads, which is what the abstention floors read.
 */
export function fitTemperature(logitRows, labels) {
  if (!logitRows.length) return 1;
  const ratio = (Math.sqrt(5) - 1) / 2;
  let [low, high] = LOG_T_RANGE;
  const loss = (logT) => negativeLogLikelihood(logitRows, labels, Math.exp(logT));
  let a = high - ratio * (high - low);
  let b = low + ratio * (high - low);
  let lossA = loss(a);
  let lossB = loss(b);
  for (let step = 0; step < TEMPERATURE_STEPS; step += 1) {
    if (lossA <= lossB) {
      high = b; b = a; lossB = lossA;
      a = high - ratio * (high - low); lossA = loss(a);
    } else {
      low = a; a = b; lossA = lossB;
      b = low + ratio * (high - low); lossB = loss(b);
    }
  }
  return Math.exp((low + high) / 2);
}

/** Per-class probabilities for one raw vector: standardized, weighted, then softened by the temperature. */
export function predictLogisticHead({ standardizer, weights, bias, temperature }, vector) {
  return softmax(logitsOf({ weights, bias }, standardize(standardizer, vector)), temperature);
}

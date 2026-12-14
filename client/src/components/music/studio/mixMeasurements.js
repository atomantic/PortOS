/** Stereo 48 kHz measurements for comparing takes and identifying potential masking. */
const db = (power) => 10 * Math.log10(Math.max(1e-12, power));
const round = (v) => Math.round(v * 10) / 10;
const mean = (list) => list.reduce((sum, v) => sum + v, 0) / Math.max(1, list.length);

// BS.1770 K-weighting shelf and high-pass coefficients for 48 kHz PCM.
function weighting() {
  let a = 0, b = 0, c = 0, d = 0;
  return (x) => {
    const y = 1.53512485958697 * x + a;
    a = -2.69169618940638 * x + 1.69065929318241 * y + b;
    b = 1.19839281085285 * x - 0.73248077421585 * y;
    const z = y + c;
    c = -2 * y + 1.99004745483398 * z + d;
    d = y - 0.99007225036621 * z;
    return z;
  };
}

// Interpolate three fractional phases with a short windowed sinc.
const phases = [0.25, 0.5, 0.75].map((phase) => {
  const taps = Array.from({ length: 16 }, (_, i) => {
    const x = Math.PI * (i - 7 - phase);
    return Math.sin(x) / x * (0.5 + 0.5 * Math.cos(x / 8));
  });
  const sum = taps.reduce((a, b) => a + b);
  return taps.map((t) => t / sum);
});

function truePeak(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    peak = Math.max(peak, Math.abs(samples[i]));
    for (const taps of phases) {
      let v = 0;
      for (let j = 0; j < taps.length; j += 1) v += taps[j] * (samples[i + j - 7] ?? 0);
      peak = Math.max(peak, Math.abs(v));
    }
  }
  return peak;
}

function bands() {
  let bass = 0;
  let body = 0;
  const energy = [0, 0, 0];
  return {
    energy,
    push(x) {
      bass += 0.02073 * (x - bass);
      body += 0.32477 * (x - body);
      energy[0] += bass * bass;
      energy[1] += (body - bass) ** 2;
      energy[2] += (x - body) ** 2;
    },
  };
}

export function measureMix(left, right, spectrumOnly = false) {
  const l = weighting();
  const r = weighting();
  const low = bands();
  const high = bands();
  let ll = 0, lr = 0, rr = 0, sum = 0;
  const windows = [];
  const blocks = [];
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    low.push(a);
    high.push(b);
    if (spectrumOnly) continue;
    ll += a * a; rr += b * b; lr += a * b;
    sum += l(a) ** 2 + r(b) ** 2;
    if ((i + 1) % 4800 === 0) {
      windows.push(sum / 4800);
      sum = 0;
      if (windows.length >= 4) blocks.push(mean(windows.slice(-4)));
    }
  }
  const spectrum = low.energy.map((v, i) => round(db((v + high.energy[i]) / (2 * left.length))));
  if (spectrumOnly) return spectrum;
  if (!blocks.length) blocks.push((sum + mean(windows) * 4800 * windows.length) / Math.max(1, left.length));
  const loudness = (v) => db(v) - 0.691;
  const audible = blocks.filter((v) => loudness(v) >= -70);
  const threshold = mean(audible) * 0.1;
  const gated = audible.filter((v) => v >= threshold);
  const peak = Math.max(truePeak(left), truePeak(right));
  const contour = [];
  const stride = Math.ceil(blocks.length / 8);
  for (let i = 0; i < blocks.length; i += stride) contour.push(round(loudness(mean(blocks.slice(i, i + stride)))));
  return {
    lufs: gated.length ? round(loudness(mean(gated))) : null,
    peak: round(db(peak * peak)), correlation: ll && rr ? Math.round(lr / Math.sqrt(ll * rr) * 100) / 100 : null,
    spectrum, contour, seconds: round(left.length / 48000),
  };
}

export function maskingHints(stems) {
  return ['bass', 'mid', 'high'].flatMap((band, i) => {
    const [a, b] = stems.filter((stem) => stem.spectrum[i] > -55).sort((a, b) => b.spectrum[i] - a.spectrum[i]);
    return b && a.spectrum[i] - b.spectrum[i] < 4 ? [band + ' overlap in lanes ' + a.number + ' and ' + b.number] : [];
  });
}

export function describeMix(m) {
  return m.lufs === null ? 'Below loudness gate' : [
    m.seconds + 's', m.lufs + ' LUFS', m.peak + ' dBTP estimated', 'L/R correlation ' + (m.correlation ?? 'unavailable'),
    'bass/mid/high RMS ' + m.spectrum.join('/') + ' dB', 'section loudness ' + m.contour.join(' → '),
  ].join(' · ');
}

// Dependency-free in-place iterative radix-2 Cooley-Tukey FFT for client audio DSP modules.

// In-place iterative radix-2 Cooley-Tukey FFT over parallel real/imag arrays
// (length must be a power of two). Decimation-in-time with an initial
// bit-reversal permutation — the textbook form, kept tiny and dependency-free.
export const fftInPlace = (re, im) => {
  const n = re.length;
  // Bit-reversal permutation.
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  // Butterflies, doubling the transform length each stage.
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let start = 0; start < n; start += len) {
      let curRe = 1;
      let curIm = 0;
      for (let k = 0; k < len >> 1; k++) {
        const i0 = start + k;
        const i1 = i0 + (len >> 1);
        const tRe = re[i1] * curRe - im[i1] * curIm;
        const tIm = re[i1] * curIm + im[i1] * curRe;
        re[i1] = re[i0] - tRe;
        im[i1] = im[i0] - tIm;
        re[i0] += tRe;
        im[i0] += tIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
};

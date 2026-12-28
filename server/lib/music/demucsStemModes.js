// Supported Demucs split modes, model plans and output filenames.
const stems = (...names) => Object.fromEntries(names.map((name) => [name, `${name}.wav`]));

// Immutable Hugging Face commits. scripts/ml/separate_demucs.py owns the matching
// repository and member allowlist; review the new files before moving a pin.
export const DEMUCS_REVISIONS = Object.freeze({
  htdemucs_ft: 'd74ac89c3a1e874fc78f152555cf4d8533f06cd4',
  htdemucs_6s: '3c5ee475be622df764938de97e4281a7b07ffa58',
});

export const modePlans = {
  'vocals-2': { model: 'htdemucs_ft', passes: 4, flags: ['--two-stems=vocals'], outputs: { vocals: 'vocals.wav', instrumental: 'no_vocals.wav' } },
  '4-stem': { model: 'htdemucs_ft', passes: 4, flags: [], outputs: stems('vocals', 'drums', 'bass', 'other') },
  '6-stem': { model: 'htdemucs_6s', passes: 1, flags: [], outputs: stems('vocals', 'drums', 'bass', 'guitar', 'piano', 'other') },
};

export const STEM_MODES = Object.freeze(Object.keys(modePlans));

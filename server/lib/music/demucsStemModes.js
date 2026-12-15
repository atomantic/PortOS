// Supported Demucs split modes, model plans and output filenames.
const stems = (...names) => Object.fromEntries(names.map((name) => [name, `${name}.wav`]));

export const modePlans = {
  'vocals-2': { model: 'htdemucs_ft', passes: 4, flags: ['--two-stems=vocals'], outputs: { vocals: 'vocals.wav', instrumental: 'no_vocals.wav' } },
  '4-stem': { model: 'htdemucs_ft', passes: 4, flags: [], outputs: stems('vocals', 'drums', 'bass', 'other') },
  '6-stem': { model: 'htdemucs_6s', passes: 1, flags: [], outputs: stems('vocals', 'drums', 'bass', 'guitar', 'piano', 'other') },
};

export const STEM_MODES = Object.freeze(Object.keys(modePlans));

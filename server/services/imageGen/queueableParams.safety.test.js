/**
 * Which backend an unpinned image job reaches, for every shape of saved settings, and the two rules
 * that hold for all of them: a paid provider renders only when the user chose it, and a job with an
 * input image never reaches a backend that takes none.
 */
import { describe, expect, it } from 'vitest';
import { CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, METERED_IMAGE_GEN_MODES } from '../../lib/generationModes.js';
import { isEditCapableMode } from '../../lib/image/imageGenCapabilities.js';
import { queueableImageParams } from './queueableParams.js';

const { LOCAL, EXTERNAL, CODEX, GEMINI, FAL, GOOGLE } = IMAGE_GEN_MODE;
const NONE = 'refused';
const sd = { external: { sdapiUrl: 'http://192.0.2.10:7860' } };
const python = { local: { pythonPath: '/opt/example/bin/python3' } };
const on = (...modes) => Object.fromEntries(modes.map((mode) => [mode, { enabled: true }]));

// `browser` takes another enabled backend when the install names none; `batch` refuses or keeps its
// own fallback. The hardware and runtime check is off, so every machine gets the same answers.
const SURFACES = {
  browser: {},
  batch: { usableInstallFallback: false, fallbackMode: EXTERNAL },
  sheet: { usableInstallFallback: false, fallbackMode: LOCAL },
};
const REQUESTS = { text: { prompt: 'example' }, image: { prompt: 'example', referenceImagePaths: ['/example/reference.png'] } };

// The backend the queue dispatches the job to (no `mode` on the params is local), or a refusal.
const backend = (imageGen, surface, request) => queueableImageParams(
  { imageGen }, { checkLocalRuntime: false, ...SURFACES[surface] }, REQUESTS[request], { what: 'examples', code: 'TEST_REFUSED' },
).then(({ params }) => params.mode ?? LOCAL, ({ status }) => (status ? NONE : 'crashed'));

// [settings, imageGen, browser text, browser image, batch text, batch image, sheet text, sheet image]
const ROWS = [
  ['nothing configured', {}, NONE, NONE, NONE, NONE, LOCAL, LOCAL],
  ['only an SD URL', sd, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ['only a python path', python, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['only a self-managed local model', { local: { modelId: 'flux2-klein-9b' } }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['only codex enabled', on(CODEX), CODEX, CODEX, CODEX, CODEX, CODEX, CODEX],
  ['only fal enabled (paid)', on(FAL), FAL, FAL, NONE, NONE, LOCAL, LOCAL],
  ['SD URL plus codex', { ...sd, ...on(CODEX) }, EXTERNAL, CODEX, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ['SD URL plus fal', { ...sd, ...on(FAL) }, EXTERNAL, FAL, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ['python path plus fal', { ...python, ...on(FAL) }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['fal plus codex, no SD URL', on(FAL, CODEX), CODEX, CODEX, CODEX, CODEX, CODEX, CODEX],
  ['SD URL, python path plus fal', { ...sd, ...python, ...on(FAL) }, EXTERNAL, LOCAL, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ['fal plus gemini', on(FAL, GEMINI), GEMINI, GEMINI, NONE, NONE, LOCAL, LOCAL],
  ['saved local', { mode: LOCAL, ...python }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['saved external with a URL', { mode: EXTERNAL, ...sd }, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, NONE],
  ...CLOUD_IMAGE_GEN_MODES.map((mode) => [`saved ${mode}`, { mode, ...on(mode) }, ...Array(6).fill(mode)]),
  ['saved codex, codex disabled', { mode: CODEX, codex: { enabled: false } }, LOCAL, LOCAL, NONE, NONE, NONE, NONE],
  ['saved codex, codex disabled, python path plus fal', { mode: CODEX, codex: { enabled: false }, ...python, ...on(FAL) }, LOCAL, LOCAL, NONE, NONE, NONE, NONE],
  ['saved codex, codex disabled, SD URL, python path plus fal', { mode: CODEX, codex: { enabled: false }, ...sd, ...python, ...on(FAL) }, EXTERNAL, LOCAL, NONE, NONE, NONE, NONE],
  ['saved codex, codex disabled, only fal enabled (paid)', { mode: CODEX, codex: { enabled: false }, ...on(FAL) }, FAL, FAL, NONE, NONE, NONE, NONE],
  ['saved fal, fal disabled, python path plus google', { mode: FAL, fal: { enabled: false }, ...python, ...on(GOOGLE) }, LOCAL, LOCAL, NONE, NONE, NONE, NONE],
  ['saved external, URL removed', { mode: EXTERNAL }, ...Array(6).fill(NONE)],
];
const COLUMNS = Object.keys(SURFACES).flatMap((surface) => Object.keys(REQUESTS).map((request) => ({ surface, request })));

// The paid providers these settings allow: the saved one, or an enabled one when nothing free can run the request.
// A saved provider that is switched off is not a choice.
function paidChoices(imageGen, request) {
  const { mode: saved } = imageGen;
  if (saved && (!CLOUD_IMAGE_GEN_MODES.includes(saved) || imageGen[saved]?.enabled)) return METERED_IMAGE_GEN_MODES.filter((mode) => mode === saved);
  const free = imageGen.local || (request === 'text' && imageGen.external)
    || CLOUD_IMAGE_GEN_MODES.some((mode) => !METERED_IMAGE_GEN_MODES.includes(mode) && imageGen[mode]?.enabled);
  return free ? [] : METERED_IMAGE_GEN_MODES.filter((mode) => imageGen[mode]?.enabled);
}

const answers = (imageGen) => Promise.all(COLUMNS.map(({ surface, request }) => backend(imageGen, surface, request)));
const allAnswers = async () => (await Promise.all(ROWS.map(async ([settings, imageGen]) => (await answers(imageGen))
  .map((mode, i) => ({ settings, imageGen, ...COLUMNS[i], mode }))))).flat();

describe('unpinned image jobs, for every shape of saved settings', () => {
  it.each(ROWS)('%s', async (_settings, imageGen, ...expected) => {
    expect(await answers(imageGen)).toEqual(expected);
  });

  it('never picks a paid provider the user did not choose', async () => {
    expect((await allAnswers()).filter(({ imageGen, request, mode }) => METERED_IMAGE_GEN_MODES.includes(mode)
      && !paidChoices(imageGen, request).includes(mode))).toEqual([]);
  });

  it('never sends a job with an input image to a backend that takes none', async () => {
    expect((await allAnswers()).filter(({ request, mode }) => request === 'image' && !isEditCapableMode(mode))).toEqual([]);
  });
});

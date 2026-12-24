/**
 * Which backend an unpinned image job reaches, for every shape of saved settings, and the two rules
 * that hold for all of them: a paid provider renders only when the user chose it, and a job with an
 * input image never reaches a backend that takes none.
 */
import { describe, expect, it } from 'vitest';
import { CLOUD_IMAGE_GEN_MODES, IMAGE_GEN_MODE, METERED_IMAGE_GEN_MODES } from '../../lib/generationModes.js';
import { isEditCapableMode } from '../../lib/image/imageGenCapabilities.js';
import { resolveQueueImageMode } from '../../lib/renderModeLadder.js';
import { queueableImageParams } from './queueableParams.js';

const { LOCAL, EXTERNAL, CODEX, GEMINI, FAL, GOOGLE } = IMAGE_GEN_MODE;
const NONE = 'refused';
const sd = { external: { sdapiUrl: 'http://192.0.2.10:7860' } };
const python = { local: { pythonPath: '/opt/example/bin/python3' } };
const on = (...modes) => Object.fromEntries(modes.map((mode) => [mode, { enabled: true }]));

// `browser` takes another enabled backend when the install names none; `batch` refuses or keeps its
// own fallback; `queue` asks the queue resolver first and then names that backend, as FableLoom does.
// The hardware and runtime check is off, so every machine gets the same answers.
const SURFACES = {
  browser: {},
  batch: { usableInstallFallback: false, fallbackMode: EXTERNAL },
  sheet: { usableInstallFallback: false, fallbackMode: LOCAL },
  queue: {},
};
const REQUESTS = { text: { prompt: 'example' }, image: { prompt: 'example', referenceImagePaths: ['/example/reference.png'] } };

// The backend the queue dispatches the job to (no `mode` on the params is local), or a refusal.
const backend = (imageGen, surface, request) => queueableImageParams({ imageGen }, {
  checkLocalRuntime: false, ...SURFACES[surface],
  ...(surface === 'queue' && { mode: resolveQueueImageMode(null, { imageGen }, { needsInputImages: request === 'image' }) }),
}, REQUESTS[request], { what: 'examples', code: 'TEST_REFUSED' }).then(({ params }) => params.mode ?? LOCAL, ({ status }) => (status ? NONE : 'crashed'));

// [settings, imageGen, browser text, browser image, batch text, batch image, sheet text, sheet image, queue text, queue image]
const ROWS = [
  ['nothing configured', {}, NONE, NONE, NONE, NONE, LOCAL, LOCAL, LOCAL, LOCAL],
  ['only an SD URL', sd, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, LOCAL, EXTERNAL, LOCAL],
  ['only a python path', python, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['only a self-managed local model', { local: { modelId: 'flux2-klein-9b' } }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['only codex enabled', on(CODEX), CODEX, CODEX, CODEX, CODEX, CODEX, CODEX, CODEX, CODEX],
  ['only fal enabled (paid)', on(FAL), FAL, FAL, NONE, NONE, LOCAL, LOCAL, FAL, FAL],
  ['SD URL plus codex', { ...sd, ...on(CODEX) }, EXTERNAL, CODEX, EXTERNAL, NONE, EXTERNAL, LOCAL, EXTERNAL, CODEX],
  ['SD URL plus fal', { ...sd, ...on(FAL) }, EXTERNAL, FAL, EXTERNAL, NONE, EXTERNAL, LOCAL, EXTERNAL, FAL],
  ['python path plus fal', { ...python, ...on(FAL) }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['fal plus codex, no SD URL', on(FAL, CODEX), CODEX, CODEX, CODEX, CODEX, CODEX, CODEX, CODEX, CODEX],
  ['SD URL, python path plus fal', { ...sd, ...python, ...on(FAL) }, EXTERNAL, LOCAL, EXTERNAL, NONE, EXTERNAL, LOCAL, EXTERNAL, LOCAL],
  ['fal plus gemini', on(FAL, GEMINI), GEMINI, GEMINI, NONE, NONE, LOCAL, LOCAL, GEMINI, GEMINI],
  ['saved local', { mode: LOCAL, ...python }, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL, LOCAL],
  ['saved external with a URL', { mode: EXTERNAL, ...sd }, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ...CLOUD_IMAGE_GEN_MODES.map((mode) => [`saved ${mode}`, { mode, ...on(mode) }, ...Array(8).fill(mode)]),
  ['saved codex, codex disabled', { mode: CODEX, codex: { enabled: false } }, LOCAL, LOCAL, NONE, NONE, NONE, NONE, LOCAL, LOCAL],
  ['saved codex, codex disabled, python path plus fal', { mode: CODEX, codex: { enabled: false }, ...python, ...on(FAL) }, LOCAL, LOCAL, NONE, NONE, NONE, NONE, LOCAL, LOCAL],
  ['saved codex, codex disabled, SD URL, python path plus fal', { mode: CODEX, codex: { enabled: false }, ...sd, ...python, ...on(FAL) }, EXTERNAL, LOCAL, NONE, NONE, NONE, NONE, EXTERNAL, LOCAL],
  ['saved codex, codex disabled, only fal enabled (paid)', { mode: CODEX, codex: { enabled: false }, ...on(FAL) }, FAL, FAL, NONE, NONE, NONE, NONE, FAL, FAL],
  ['saved fal, fal disabled, python path plus google', { mode: FAL, fal: { enabled: false }, ...python, ...on(GOOGLE) }, LOCAL, LOCAL, NONE, NONE, NONE, NONE, LOCAL, LOCAL],
  ['saved external, URL removed', { mode: EXTERNAL }, ...Array(6).fill(NONE), LOCAL, LOCAL],
  ['saved external, no URL, python path plus fal', { mode: EXTERNAL, ...python, ...on(FAL) }, ...Array(6).fill(NONE), LOCAL, LOCAL],
  ['saved external, no URL, only fal enabled (paid)', { mode: EXTERNAL, ...on(FAL) }, ...Array(6).fill(NONE), FAL, FAL],
  ['saved external with a URL, python path plus fal', { mode: EXTERNAL, ...sd, ...python, ...on(FAL) }, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, LOCAL],
  ['saved external with a URL, codex plus fal', { mode: EXTERNAL, ...sd, ...on(CODEX, FAL) }, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, NONE, EXTERNAL, CODEX],
];
const COLUMNS = Object.keys(SURFACES).flatMap((surface) => Object.keys(REQUESTS).map((request) => ({ surface, request })));

// The paid providers these settings allow: the saved one, or an enabled one when nothing free can run the request.
// A saved provider that cannot run the request is not a choice: switched off, or External without a URL or with an input image.
function paidChoices(imageGen, request) {
  const { mode: saved } = imageGen;
  const savedRuns = saved === LOCAL || (saved === EXTERNAL ? request === 'text' && imageGen.external : imageGen[saved]?.enabled);
  if (savedRuns) return METERED_IMAGE_GEN_MODES.filter((mode) => mode === saved);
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

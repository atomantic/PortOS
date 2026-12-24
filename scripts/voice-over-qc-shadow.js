// Run the pipeline's authoritative voice-over QC and a local native-audio model on synthetic WAVs.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pcmToWavBuffer } from '../server/lib/chiptuneRender.js';
import { fetchWithTimeout } from '../server/lib/fetchWithTimeout.js';
import { installLocalServerKeyFetch } from '../server/lib/localServerKeys.js';
import { wavDurationMs } from '../server/lib/wavAudioFile.js';
import { verifyRenderedLine } from '../server/services/pipeline/audio.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const run = promisify(execFile);
const DIMENSIONS = ['silence', 'noise', 'pronunciation', 'delivery'];
const RATINGS = ['present', 'absent', 'uncertain'];
const SAMPLE_RATE = 16000;
const SCRIPT = 'Keep the lantern by the window.';
const PROMPT = [
  'Listen to this voice-over recording and rate four possible problems.',
  'Silence means missing audible speech. Noise means intrusive background sound.',
  'Pronunciation means an audible garble or unusual articulation, allowing ordinary accents.',
  'Delivery means conspicuously rushed, slow, or irregular pacing.',
  'Rate each problem as present, absent, or uncertain. Do not transcribe the recording.',
].join(' ');

function loopback(port) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Both services require explicit numeric loopback ports.');
  }
  return `http://127.0.0.1:${Number(port)}`;
}

async function getJson(base, path, options) {
  const response = await fetchWithTimeout(`${base}${path}`, { ...options, redirect: 'error' }, 30_000);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Local audio endpoint returned HTTP ${response.status} for ${path}`);
  }
  return response.json();
}

async function askAudio(base, model, wav, prompt, properties) {
  const content = [{ type: 'text', text: prompt }];
  if (wav) content.push({ type: 'input_audio', input_audio: { format: 'wav', data: wav.toString('base64') } });
  const response = await getJson(base, '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      temperature: 0,
      max_tokens: 512,
      chat_template_kwargs: { enable_thinking: false },
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'voice_over_qc',
          schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
        },
      },
      messages: [{ role: 'user', content }],
    }),
  });
  const choice = response.choices?.[0];
  if (response.model !== model || choice?.finish_reason !== 'stop') {
    throw new Error('The selected model did not return a complete native-audio result.');
  }
  return { value: JSON.parse(choice.message.content), promptTokens: response.usage?.prompt_tokens };
}

function pcmWav(samples) {
  return pcmToWavBuffer(samples, { sampleRate: SAMPLE_RATE });
}

async function verifyAudioSupport(base, model) {
  const { modalities } = await getJson(base, '/props');
  if (modalities?.audio !== true) throw new Error('The endpoint does not advertise audio input.');
  const { data } = await getJson(base, '/v1/models');
  if (!data?.some(({ id }) => id === model)) throw new Error('The selected model is absent from the endpoint.');

  const probe = pcmWav(Float32Array.from({ length: SAMPLE_RATE }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 440 * i / SAMPLE_RATE)));
  const prompt = 'Return a JSON boolean named ready.';
  const schema = { ready: { type: 'boolean' } };
  const textOnly = await askAudio(base, model, null, prompt, schema);
  const withAudio = await askAudio(base, model, probe, prompt, schema);
  if (!Number.isInteger(textOnly.promptTokens) || !Number.isInteger(withAudio.promptTokens)
    || withAudio.promptTokens <= textOnly.promptTokens) {
    throw new Error('The selected endpoint did not show evidence of processing the synthetic WAV.');
  }
  return { textPromptTokens: textOnly.promptTokens, audioPromptTokens: withAudio.promptTokens };
}

async function makeFixtures(dir) {
  const clean = join(dir, 'clean.wav');
  const mispronounced = join(dir, 'mispronounced.wav');
  const rushed = join(dir, 'rushed.wav');
  const noisy = join(dir, 'noisy.wav');
  const synthesize = (path, speech, speed = '155') => run('espeak', ['-v', 'en-us', '-s', speed, '-w', path, speech], { timeout: 15_000 });
  await synthesize(clean, SCRIPT);
  await synthesize(mispronounced, "Keep the [[l'AEnt3n]] by the window.");
  await synthesize(rushed, SCRIPT, '315');
  await run('ffmpeg', ['-v', 'error', '-i', clean, '-f', 'lavfi', '-i', 'anoisesrc=r=22050:a=0.12:seed=410',
    '-filter_complex', 'amix=inputs=2:duration=first:normalize=0', noisy], { timeout: 15_000 });
  const cleanWav = await readFile(clean);
  const silent = pcmWav(new Float32Array(Math.round(SAMPLE_RATE * wavDurationMs(cleanWav) / 1000)));
  return [
    { name: 'clean', expected: [], wav: cleanWav },
    { name: 'mispronounced', expected: ['pronunciation'], wav: await readFile(mispronounced) },
    { name: 'silent', expected: ['silence'], wav: silent },
    { name: 'noisy', expected: ['noise'], wav: await readFile(noisy) },
    { name: 'rushed', expected: ['delivery'], wav: await readFile(rushed) },
  ];
}

async function shadow(base, model, wav, expected) {
  const started = performance.now();
  try {
    const properties = Object.fromEntries(DIMENSIONS.map((key) => [key, { type: 'string', enum: RATINGS }]));
    const { value: ratings } = await askAudio(base, model, wav, PROMPT, properties);
    if (!ratings || Object.keys(ratings).length !== DIMENSIONS.length || DIMENSIONS.some((key) => !RATINGS.includes(ratings[key]))) {
      throw new Error('Invalid native-audio ratings.');
    }
    return {
      status: 'scored',
      ratings,
      missed: expected.filter((key) => ratings[key] === 'absent'),
      falsePositives: DIMENSIONS.filter((key) => !expected.includes(key) && ratings[key] === 'present'),
      uncertain: DIMENSIONS.filter((key) => ratings[key] === 'uncertain'),
      latencyMs: Math.round(performance.now() - started),
    };
  } catch {
    return { status: 'unverified', latencyMs: Math.round(performance.now() - started) };
  }
}

export async function compareVoiceOverQc({ nativePort, whisperPort, model }, makeSamples = makeFixtures) {
  // The Node environment proxy (if enabled) must bypass both loopback requests.
  const proxyBypass = process.env.no_proxy || process.env.NO_PROXY || '';
  const hasProxy = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY'].some((key) => process.env[key]);
  if (hasProxy && !proxyBypass.split(',').some((host) => ['127.0.0.1', '*'].includes(host.trim()))) {
    throw new Error('Set NO_PROXY=127.0.0.1 and no_proxy=127.0.0.1 before running the study.');
  }
  const native = loopback(nativePort);
  const whisper = loopback(whisperPort);
  if (!model?.trim()) throw new Error('Choose a local audio model with --model.');
  const audioProbe = await verifyAudioSupport(native, model);

  const dir = await mkdtemp(join(tmpdir(), 'voice-over-qc-'));
  try {
    const samples = [];
    for (const { name, expected, wav } of await makeSamples(dir)) {
      const started = performance.now();
      const result = await verifyRenderedLine({ wav, text: SCRIPT }, { endpoint: whisper, language: 'en', redirect: 'error' });
      const stt = {
        ...result,
        latencyMs: Math.round(performance.now() - started),
        missedProblem: result.status === 'matched' && expected.length > 0,
        falsePositive: result.status === 'mismatch' && expected.length === 0,
      };
      samples.push({ name, expected, durationMs: wavDurationMs(wav), stt, shadow: await shadow(native, model, wav, expected) });
    }
    return { model, audioProbe, providerCostUsd: 0, samples };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  // A separate process: the audio endpoint may be a server PortOS launched with a key.
  installLocalServerKeyFetch();
  const { values } = parseArgs({
    options: { 'native-port': { type: 'string' }, 'whisper-port': { type: 'string' }, model: { type: 'string' } },
  });
  const report = await compareVoiceOverQc({ nativePort: values['native-port'], whisperPort: values['whisper-port'], model: values.model });
  console.log(JSON.stringify(report, null, 2));
  if (report.samples.some(({ stt, shadow: result }) => stt.status === 'unverified' || result.status === 'unverified')) {
    process.exitCode = 1;
  }
}

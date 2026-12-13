/**
 * Qwen3-TTS synthesis adapter (#5381).
 *
 * Implements synthesis, voice design inference, consented cloning, and
 * streaming over the isolated Python runtime.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerError } from '../../lib/errorHandler.js';
import { isAppleSilicon } from '../../lib/platform.js';
import {
  DEFAULT_CLONE_MODEL,
  DEFAULT_DESIGN_MODEL,
  QWEN3_TTS_RUNNER_SCRIPT,
  QWEN3_TTS_MODELS_DIR,
  resolveQwen3Python,
  runQwen3Child,
} from './qwen3TtsRuntime.js';

const QWEN3_DEFAULT_PRESETS = Object.freeze([
  { id: 'qwen3-tts:warm-narrator', instructions: 'A warm, calm, friendly narrator with a steady, soothing pace and a gentle, even tone.', voice: 'warm-narrator', name: 'Warm Narrator (1.7B Design)', label: 'Warm Narrator (1.7B Design)', gender: 'neutral', language: 'en' },
  { id: 'qwen3-tts:expressive-alto', instructions: 'An expressive adult female alto voice with a rich low register, vivid emotion and dynamic intonation.', voice: 'expressive-alto', name: 'Expressive Alto (1.7B Design)', label: 'Expressive Alto (1.7B Design)', gender: 'female', language: 'en' },
  { id: 'qwen3-tts:clear-baritone', instructions: 'A clear, confident adult male baritone with a deep resonant tone and crisp, precise articulation.', voice: 'clear-baritone', name: 'Clear Baritone (1.7B Design)', label: 'Clear Baritone (1.7B Design)', gender: 'male', language: 'en' },
]);

/**
 * Synthesize speech using the Qwen3-TTS runtime.
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {string} [opts.mode] 'design' | 'clone' | 'synthesize' | 'fine-tuned'
 * @param {string} [opts.instructions] Prompt delivery / voice characterization
 * @param {number} [opts.seed] RNG seed for reproducibility
 * @param {number} [opts.rate] Speech rate multiplier (0.25 - 4.0)
 * @param {string} [opts.referenceAudio] Path to reference WAV for cloning
 * @param {string} [opts.referenceTranscript] Transcript for reference audio
 * @param {string} [opts.checkpointPath] Path to fine-tuned model checkpoint
 * @param {string} [opts.modelId] HuggingFace model identifier
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ wav: Buffer, latencyMs: number, firstAudioMs: number, engine: 'qwen3-tts', modelRevision: string, effectiveControls: object }>}
 */
export async function synthesizeQwen3(text, opts = {}, signal) {
  signal?.throwIfAborted();
  const python = await resolveQwen3Python();
  signal?.throwIfAborted();
  if (!python) {
    throw new ServerError('Qwen3-TTS runtime Python environment is not available', {
      status: 503,
      code: 'QWEN3_RUNTIME_UNAVAILABLE',
    });
  }

  // A preset's own delivery instruction applies only when nothing more specific (profile
  // instructions, clone or checkpoint) supplies one; otherwise every preset sounds alike.
  const explicitMode = Boolean(opts.mode || opts.referenceAudio);
  const instructions = opts.instructions
    || (explicitMode ? undefined : QWEN3_DEFAULT_PRESETS.find((p) => p.voice === opts.voice)?.instructions);
  const mode = opts.mode || (opts.referenceAudio ? 'clone' : (instructions ? 'design' : 'synthesize'));
  const fineTuned = mode === 'fine-tuned';
  if (fineTuned && (!opts.checkpointPath || !opts.modelId)) {
    throw new ServerError('Fine-tuned Qwen3-TTS voice has no promoted checkpoint', {
      status: 503,
      code: 'QWEN3_RUNTIME_UNAVAILABLE',
    });
  }
  // A fine-tuned profile's modelId is the sealed checkpoint revision it promoted.
  const modelId = opts.modelId || (mode === 'clone' ? DEFAULT_CLONE_MODEL : DEFAULT_DESIGN_MODEL);
  const rate = typeof opts.rate === 'number' && Number.isFinite(opts.rate)
    ? Math.max(0.25, Math.min(4.0, opts.rate))
    : 1.0;
  const seed = Number.isInteger(opts.seed) ? opts.seed : 42;

  const args = [
    ...(isAppleSilicon() ? ['-I'] : []),
    QWEN3_TTS_RUNNER_SCRIPT,
    '--mode', mode,
    '--stdin-json',
    '--rate', String(rate),
    '--seed', String(seed),
    '--model-id', modelId,
    '--models-dir', QWEN3_TTS_MODELS_DIR,
  ];

  if (opts.referenceAudio) {
    args.push('--reference-audio', opts.referenceAudio);
  }
  if (opts.checkpointPath) {
    args.push('--checkpoint-path', opts.checkpointPath);
  }

  // Keep synthesis text and prompts out of operating-system process listings.
  const input = JSON.stringify({
    text,
    instructions: instructions || undefined,
    reference_transcript: opts.referenceTranscript || undefined,
  });
  const t0 = performance.now();

  const tempDir = await mkdtemp(join(tmpdir(), 'portos-qwen3-'));
  const tempOut = join(tempDir, 'speech.wav');
  try {
    args.push('--output-wav', tempOut);
    const { code, stdout, stderr, inputFailed, timedOut } = await runQwen3Child(python, args, {
      timeoutMs: 5 * 60 * 1000, signal, input, stdoutLimit: 8192,
    });
    if (timedOut) {
      throw new ServerError('Qwen3-TTS model inference timed out', { status: 504, code: 'QWEN3_SYNTHESIS_TIMEOUT' });
    }
    if (code !== 0 || inputFailed) {
      let failure;
      try { failure = JSON.parse(stderr.trim().split(/\r?\n/).at(-1)); } catch { /* Process failure without structured output. */ }
      const unavailable = failure?.code === 'QWEN3_RUNTIME_UNAVAILABLE';
      throw new ServerError(unavailable ? 'Qwen3-TTS operation is unavailable for this runtime, model or control' : 'Qwen3-TTS model inference failed', {
        status: unavailable ? 503 : 502,
        code: unavailable ? 'QWEN3_RUNTIME_UNAVAILABLE' : 'QWEN3_SYNTHESIS_FAILED',
      });
    }

    let result;
    try { result = JSON.parse(stdout.trim()); } catch { /* Invalid adapter output is never successful speech. */ }
    // Fine-tuned speech must come from exactly the promoted checkpoint bytes.
    const revisionMatches = fineTuned
      ? result?.modelRevision === modelId && result?.effectiveControls?.mode === 'fine-tuned'
      : typeof result?.modelRevision === 'string' && result.modelRevision.startsWith(`${modelId}@`)
        && /^[a-f0-9]{40}$/.test(result.modelRevision.slice(modelId.length + 1))
        && ['design', 'clone'].includes(result.effectiveControls?.mode);
    if (result?.ok !== true || !revisionMatches
      || result.effectiveControls?.rate !== rate || result.effectiveControls?.seed !== seed) {
      throw new ServerError('Qwen3-TTS returned invalid inference evidence', { status: 502, code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });
    }

    const wavBuffer = await readFile(tempOut);
    const { wavDurationMs } = await import('../../lib/wavAudioFile.js');
    if (wavDurationMs(wavBuffer) <= 0) {
      throw new ServerError('Qwen3-TTS returned no playable WAV', { status: 502, code: 'QWEN3_SYNTHESIS_INVALID_RESULT' });
    }
    // This adapter buffers the whole WAV; audio cannot be played before this read.
    const elapsedMs = Math.round(performance.now() - t0);
    const firstAudioMs = elapsedMs;

    return {
      wav: wavBuffer,
      latencyMs: elapsedMs,
      firstAudioMs,
      engine: 'qwen3-tts',
      modelRevision: result.modelRevision,
      effectiveControls: result.effectiveControls,
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * List available voice presets and archetypes for Qwen3-TTS.
 */
export async function listQwen3Voices() {
  return QWEN3_DEFAULT_PRESETS.map(({ instructions: _instructions, ...preset }) => preset);
}

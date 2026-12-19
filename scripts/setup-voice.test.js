// Script-boundary coverage for scripts/setup-voice.sh: runs the real script in a
// disposable HOME with a `curl` stub on PATH, so no network, model or host state
// is touched. The stub can fail a chosen transfer after writing a partial file
// to the requested destination — what a dropped connection leaves behind.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createHash } from 'crypto';
import {
  PIPER_RELEASE_ARCHIVE_SHA256,
  PIPER_VOICES_HF_COMMIT,
  WHISPER_HF_COMMIT,
  inspectVoiceAsset,
} from '../server/lib/voice/modelAssets.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const VOICE = 'en_US-test-low';
// The curl stub's payloads; the real digest tables may be swapped under VITEST.
const STUB_ARCHIVE_SHA256 = createHash('sha256').update('archive-ok').digest('hex');
const STUB_WHISPER_SHA256 = createHash('sha256').update('whisper-v1').digest('hex');
const STUB_ONNX_SHA256 = createHash('sha256').update('onnx-v1').digest('hex');
const ARCHIVE_NAMES = Object.keys(PIPER_RELEASE_ARCHIVE_SHA256);
const CURL_STUB = `#!/usr/bin/env bash
dest=""; head=0; url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o) dest="$2"; shift 2 ;;
    --head) head=1; shift ;;
    --fail|--location|--silent|--progress-bar) shift ;;
    *) url="$1"; shift ;;
  esac
done
echo "$head $url" >> "$CURL_LOG"
if [[ $head == 1 ]]; then
  [[ -n "\${CURL_REMOTE_SIZE:-}" ]] || exit 22
  printf 'HTTP/2 200\\r\\ncontent-length: %s\\r\\n\\r\\n' "$CURL_REMOTE_SIZE"
  exit 0
fi
if [[ -n "\${CURL_FAIL_MATCH:-}" && "$url" == *"\${CURL_FAIL_MATCH}"* ]]; then
  [[ -n "$dest" ]] && printf 'partial' > "$dest"
  exit 18
fi
case "$url" in
  *.tar.gz) printf 'archive-%s' "\${CURL_ARCHIVE_TAG:-ok}" > "$dest" ;;
  *.onnx.json)
    if [[ -n "$CURL_PIPER_CONFIG" ]]; then printf '%s' "$CURL_PIPER_CONFIG" > "$dest"
    else printf '{"audio":{"sample_rate":22050}}' > "$dest"; fi ;;
  *.onnx) printf 'onnx-%s' "\${CURL_TAG:-v1}" > "$dest" ;;
  *) printf 'whisper-%s' "\${CURL_TAG:-v1}" > "$dest" ;;
esac
`;
const UNAME_STUB = `#!/usr/bin/env bash
case "$1" in
  -s) printf '%s\\n' "\${FAKE_UNAME_S:-Linux}" ;;
  -m) printf '%s\\n' "\${FAKE_UNAME_M:-x86_64}" ;;
  *) exit 2 ;;
esac
`;
const SYSCTL_STUB = `#!/usr/bin/env bash
[[ "$*" == "-n hw.optional.arm64" ]] || exit 2
printf '%s\\n' "\${FAKE_HW_ARM64:-0}"
`;
const UNZIP_STUB = `#!/usr/bin/env bash
dest=""; archive=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -d) dest="$2"; shift 2 ;;
    -q|-o) shift ;;
    *) archive="$1"; shift ;;
  esac
done
echo "extract $archive" >> "$CURL_LOG"
base="\${MODEL_NAME:-ggml-test.bin}"
base="\${base%.bin}"
mkdir -p "$dest/\${base}-encoder.mlmodelc"
if [[ -n "\${UNZIP_FAIL:-}" ]]; then exit 9; fi
: > "$dest/\${base}-encoder.mlmodelc/model.mil"
`;
const TAR_STUB = `#!/usr/bin/env bash
dest=""; archive=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -C) dest="$2"; shift 2 ;;
    xzf) archive="$2"; shift 2 ;;
    *) shift ;;
  esac
done
echo "extract $archive" >> "$CURL_LOG"
if [[ "$archive" != *phonemize* ]]; then
  mkdir -p "$dest/piper"
  printf '#!/bin/sh\\n' > "$dest/piper/piper"
  chmod +x "$dest/piper/piper"
else
  mkdir -p "$dest/piper-phonemize/lib"
  : > "$dest/piper-phonemize/lib/libpiper_phonemize.so"
  : > "$dest/piper-phonemize/lib/libpiper_phonemize.dylib"
fi
`;

describe.skipIf(process.platform === 'win32')('setup-voice.sh model provisioning', () => {
  let home;
  let stubDir;
  let voices;
  let models;
  let log;

  const run = (env = {}) => spawnSync('bash', [join(ROOT, 'scripts/setup-voice.sh')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: home,
      PATH: `${stubDir}:${process.env.PATH}`,
      STT_ENGINE: 'web-speech',
      TTS_ENGINE: 'piper',
      VOICE_NAME: VOICE,
      MODEL_NAME: 'ggml-test.bin',
      CURL_LOG: log,
      PORTOS_TEST_ARCHIVE_SHA256: JSON.stringify(Object.fromEntries(ARCHIVE_NAMES.map((n) => [n, STUB_ARCHIVE_SHA256]))),
      ...env,
    },
  });
  const downloads = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l.startsWith('0 ')) : []);
  const onnx = () => join(voices, `${VOICE}.onnx`);
  const leftovers = (dir) => readdirSync(dir).filter((f) => f.includes('.part.'));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'setup-voice-'));
    stubDir = join(home, 'stub');
    mkdirSync(stubDir);
    writeFileSync(join(stubDir, 'curl'), CURL_STUB);
    chmodSync(join(stubDir, 'curl'), 0o755);
    writeFileSync(join(stubDir, 'uname'), UNAME_STUB);
    chmodSync(join(stubDir, 'uname'), 0o755);
    writeFileSync(join(stubDir, 'tar'), TAR_STUB);
    chmodSync(join(stubDir, 'tar'), 0o755);
    writeFileSync(join(stubDir, 'sysctl'), SYSCTL_STUB);
    chmodSync(join(stubDir, 'sysctl'), 0o755);
    writeFileSync(join(stubDir, 'unzip'), UNZIP_STUB);
    chmodSync(join(stubDir, 'unzip'), 0o755);
    log = join(home, 'curl.log');
    // Pretend the Piper binary and its libs are already installed.
    const piper = join(home, '.portos/voice/piper');
    mkdirSync(join(piper, 'lib'), { recursive: true });
    writeFileSync(join(piper, 'piper'), '#!/bin/sh\n');
    chmodSync(join(piper, 'piper'), 0o755);
    writeFileSync(join(piper, 'lib/libpiper_phonemize.1.dylib'), 'x');
    voices = join(home, '.portos/voice/voices');
    models = join(home, '.portos/voice/models');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it.each([
    ['ONNX', `${VOICE}.onnx`],
    ['sidecar', '.onnx.json'],
  ])('leaves no partial Piper asset when the %s transfer drops, then recovers on retry', (_label, failMatch) => {
    const failed = run({ CURL_FAIL_MATCH: failMatch });
    expect(failed.status).toBe(18);
    expect(existsSync(onnx())).toBe(false);
    expect(leftovers(voices)).toEqual([]);

    const retry = run();
    expect(retry.status).toBe(0);
    expect(inspectVoiceAsset('piper', onnx()).state).toBe('verified');
  });

  it.each([
    ['Linux', 'x86_64', 'linux_x86_64'],
    ['Darwin', 'x86_64', 'macos_x64'],
    ['Linux', 'aarch64', 'linux_aarch64'],
    ['Darwin', 'arm64', 'macos_aarch64'],
  ])('selects published Piper and phonemize archives for %s/%s', (system, machine, suffix) => {
    rmSync(join(home, '.portos/voice/piper'), { recursive: true, force: true });
    const result = run({ FAKE_UNAME_S: system, FAKE_UNAME_M: machine });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const urls = downloads().join('\n');
    expect(urls).toContain(`piper_${suffix}.tar.gz`);
    expect(urls).toContain(`piper-phonemize_${suffix}.tar.gz`);
  });

  it.each([
    ['1', 'macos_aarch64'],
    ['0', 'macos_x64'],
  ])('uses the hardware probe for a Rosetta x86_64 shell (hw.optional.arm64=%s)', (hwArm64, suffix) => {
    rmSync(join(home, '.portos/voice/piper'), { recursive: true, force: true });
    const result = run({ FAKE_UNAME_S: 'Darwin', FAKE_UNAME_M: 'x86_64', FAKE_HW_ARM64: hwArm64 });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    const urls = downloads().join('\n');
    expect(urls).toContain(`piper_${suffix}.tar.gz`);
    expect(urls).toContain(`piper-phonemize_${suffix}.tar.gz`);
  });

  it('provisions Piper Alba when no voice override is provided', () => {
    const voice = 'en_GB-alba-medium';
    const result = run({
      VOICE_NAME: '',
      PORTOS_TEST_MODEL_SHA256: JSON.stringify({ [`${voice}.onnx`]: STUB_ONNX_SHA256 }),
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(inspectVoiceAsset('piper', join(voices, `${voice}.onnx`)).state).toBe('verified');
  });

  it('rejects an unsupported platform before requesting an archive', () => {
    rmSync(join(home, '.portos/voice/piper'), { recursive: true, force: true });
    const result = run({ FAKE_UNAME_S: 'FreeBSD', FAKE_UNAME_M: 'x86_64' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unsupported Piper platform: freebsd/x86_64');
    expect(downloads()).toEqual([]);
  });

  it('rejects a mismatched Piper archive before extracting and leaves the install untouched', () => {
    const piperDir = join(home, '.portos/voice/piper');
    rmSync(join(piperDir, 'piper')); // binary missing → archive is fetched; lib/ is the existing content
    const result = run({ FAKE_UNAME_S: 'Linux', FAKE_UNAME_M: 'x86_64', CURL_ARCHIVE_TAG: 'evil' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('SHA-256');
    expect(readFileSync(log, 'utf8')).not.toContain('extract');
    expect(readdirSync(piperDir)).toEqual(['lib']);
    expect(readdirSync(join(home, '.portos/voice')).filter((f) => f.startsWith('.piper') || f.includes('.part.'))).toEqual([]);
  });

  it('rejects a mismatched phonemize archive before extracting and installs no libs', () => {
    const piperDir = join(home, '.portos/voice/piper');
    rmSync(join(piperDir, 'lib'), { recursive: true });
    const result = run({ FAKE_UNAME_S: 'Linux', FAKE_UNAME_M: 'x86_64', PORTOS_TEST_ARCHIVE_SHA256: JSON.stringify({ 'piper-phonemize_linux_x86_64.tar.gz': '0'.repeat(64) }) });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('SHA-256');
    expect(readFileSync(log, 'utf8')).not.toContain('extract');
    expect(existsSync(join(piperDir, 'lib'))).toBe(false);
  });

  it('rejects an archive with no pinned digest', () => {
    const result = spawnSync('node', [join(ROOT, 'scripts/voice-asset.js'), 'verify-archive', 'piper_linux_riscv.tar.gz', join(ROOT, 'package.json')], { encoding: 'utf8' });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no pinned sha256');
  });

  it('repairs a poisoned ONNX with no sidecar instead of reporting ready', () => {
    mkdirSync(voices, { recursive: true });
    writeFileSync(onnx(), 'partial');
    const result = run();
    expect(result.status).toBe(0);
    expect(downloads()).toHaveLength(2);
    expect(readFileSync(onnx(), 'utf8')).toBe('onnx-v1');
    expect(inspectVoiceAsset('piper', onnx()).state).toBe('verified');
  });

  it('rejects a staged incompatible voice with an actionable diagnostic', () => {
    const result = run({ CURL_PIPER_CONFIG: '{"audio":{"sample_rate":22050},"phoneme_id_map":{"aɪ":[161]}}' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/aɪ.*newer Piper runtime/);
    expect(existsSync(onnx())).toBe(false);
    expect(leftovers(voices)).toEqual([]);
  });

  it('repairs a receipted incompatible voice using the pinned compatible pair', () => {
    const broken = '{"audio":{"sample_rate":22050},"phoneme_id_map":{"aɪ":[161]}}';
    const files = [[`${VOICE}.onnx`, 'retrained-onnx'], [`${VOICE}.onnx.json`, broken]];
    mkdirSync(voices, { recursive: true });
    for (const [name, bytes] of files) writeFileSync(join(voices, name), bytes);
    writeFileSync(`${onnx()}.portos-complete.json`, JSON.stringify({
      version: 1, files: files.map(([name, bytes]) => ({
        name, size: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex'),
      })),
    }));
    expect(run().status).toBe(0);
    expect(downloads()).toHaveLength(2);
    expect(downloads()[0]).toContain(`/resolve/${PIPER_VOICES_HF_COMMIT}/`);
    expect(readFileSync(onnx(), 'utf8')).toBe('onnx-v1');
    expect(inspectVoiceAsset('piper', onnx()).state).toBe('verified');
  });

  it('keeps the existing pair when its replacement fails partway, and writes no new receipt', () => {
    expect(run().status).toBe(0);
    const receipt = readFileSync(`${onnx()}.portos-complete.json`, 'utf8');
    // Same-size tamper: only the hash pass can tell, and it forces a re-download.
    writeFileSync(onnx(), 'onnx-vX');
    const failed = run({ CURL_FAIL_MATCH: '.onnx.json', CURL_TAG: 'v2' });
    expect(failed.status).toBe(18);
    expect(readFileSync(onnx(), 'utf8')).toBe('onnx-vX');
    expect(readFileSync(`${onnx()}.portos-complete.json`, 'utf8')).toBe(receipt);
    expect(leftovers(voices)).toEqual([]);
  });

  it('adopts a complete pre-receipt pair without any download', () => {
    mkdirSync(voices, { recursive: true });
    writeFileSync(onnx(), 'legacy-onnx');
    writeFileSync(`${onnx()}.json`, '{"audio":{"sample_rate":22050}}');
    expect(run().status).toBe(0);
    expect(downloads()).toEqual([]);
    expect(readFileSync(onnx(), 'utf8')).toBe('legacy-onnx');
    expect(inspectVoiceAsset('piper', onnx()).state).toBe('verified');
  });

  describe('temporary staging', () => {
    it('removes the Piper phonemize temp dir when its download fails', () => {
      const tmp = join(home, 'tmp');
      mkdirSync(tmp);
      rmSync(join(home, '.portos/voice/piper/lib/libpiper_phonemize.1.dylib'));
      const failed = run({ TMPDIR: tmp, CURL_FAIL_MATCH: 'piper-phonemize' });
      expect(failed.status).toBe(18);
      expect(readdirSync(tmp)).toEqual([]);
    });

    describe('CoreML encoder', () => {
      const encoder = () => join(models, 'ggml-test-encoder.mlmodelc');
      const coremlEnv = () => {
        writeFileSync(join(stubDir, 'whisper-server'), '#!/bin/sh\n');
        chmodSync(join(stubDir, 'whisper-server'), 0o755);
        return { STT_ENGINE: 'whisper', TTS_ENGINE: 'qwen3-tts', INSTALL_COREML: '1', FAKE_UNAME_S: 'Darwin' };
      };
      const residue = () => readdirSync(models).filter((f) => f.includes('.part.') || f.includes('.coreml.') || f.endsWith('.zip'));

      it.each([
        ['download', { CURL_FAIL_MATCH: 'encoder.mlmodelc.zip' }, 18],
        ['unzip', { UNZIP_FAIL: '1' }, 9],
      ])('leaves no zip, stage dir or encoder dir when the %s fails, then recovers', (_label, fail, status) => {
        const env = coremlEnv();
        expect(run({ ...env, ...fail }).status).toBe(status);
        expect(existsSync(encoder())).toBe(false);
        expect(residue()).toEqual([]);
        expect(run(env).status).toBe(0);
        expect(existsSync(join(encoder(), 'model.mil'))).toBe(true);
        expect(residue()).toEqual([]);
      });
    });
  });

  describe('Whisper model', () => {
    const model = () => join(models, 'ggml-test.bin');
    const whisperEnv = () => {
      writeFileSync(join(stubDir, 'whisper-server'), '#!/bin/sh\n');
      chmodSync(join(stubDir, 'whisper-server'), 0o755);
      return { STT_ENGINE: 'whisper', TTS_ENGINE: 'qwen3-tts' };
    };

    it('drops a partial download instead of leaving a model at the final path', () => {
      const env = whisperEnv();
      const failed = run({ ...env, CURL_FAIL_MATCH: 'ggml-test.bin' });
      expect(failed.status).toBe(18);
      expect(existsSync(model())).toBe(false);
      expect(leftovers(models)).toEqual([]);
      expect(run(env).status).toBe(0);
      expect(inspectVoiceAsset('whisper', model()).state).toBe('verified');
    });

    it('re-downloads a pre-receipt file whose size differs from the remote one', () => {
      const env = whisperEnv();
      mkdirSync(models, { recursive: true });
      writeFileSync(model(), 'trunc');
      expect(run({ ...env, CURL_REMOTE_SIZE: '9' }).status).toBe(0);
      expect(readFileSync(model(), 'utf8')).toBe('whisper-v1');
    });

    it('adopts a pre-receipt file whose size matches, and leaves it alone when the remote size is unknown', () => {
      const env = whisperEnv();
      mkdirSync(models, { recursive: true });
      writeFileSync(model(), 'custom-model');
      expect(run(env).status).toBe(0);
      expect(downloads()).toEqual([]);
      expect(inspectVoiceAsset('whisper', model()).state).toBe('unverified');
      expect(run({ ...env, CURL_REMOTE_SIZE: String('custom-model'.length) }).status).toBe(0);
      expect(downloads()).toEqual([]);
      expect(readFileSync(model(), 'utf8')).toBe('custom-model');
      expect(inspectVoiceAsset('whisper', model()).state).toBe('verified');
    });
  });

  describe('pinned HuggingFace commits and catalog SHA-256 verification', () => {
    const setupWhisperStub = () => {
      writeFileSync(join(stubDir, 'whisper-server'), '#!/bin/sh\n');
      chmodSync(join(stubDir, 'whisper-server'), 0o755);
    };

    it('uses pinned 40-char commit SHAs (never /resolve/main/) for Whisper, CoreML, and Piper downloads', () => {
      setupWhisperStub();
      const result = run({
        STT_ENGINE: 'whisper',
        TTS_ENGINE: 'piper',
        INSTALL_COREML: '1',
        FAKE_UNAME_S: 'Darwin',
      });
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
      const urls = downloads();
      expect(urls.length).toBeGreaterThanOrEqual(4);
      for (const line of urls) {
        expect(line).not.toContain('/resolve/main/');
      }
      expect(urls).toContain(`0 https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_HF_COMMIT}/ggml-test.bin`);
      expect(urls).toContain(`0 https://huggingface.co/ggerganov/whisper.cpp/resolve/${WHISPER_HF_COMMIT}/ggml-test-encoder.mlmodelc.zip`);
      expect(urls).toContain(`0 https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_HF_COMMIT}/en/en_US/test/low/en_US-test-low.onnx`);
      expect(urls).toContain(`0 https://huggingface.co/rhasspy/piper-voices/resolve/${PIPER_VOICES_HF_COMMIT}/en/en_US/test/low/en_US-test-low.onnx.json`);
    });

    it('rejects a mismatched curated Whisper model before promotion, and promotes on match', () => {
      setupWhisperStub();
      const catalogModel = 'ggml-base.en.bin';
      const target = join(models, catalogModel);
      // Real frozen catalog table rejects stub payload without any test override.
      const mismatched = run({ STT_ENGINE: 'whisper', TTS_ENGINE: 'qwen3-tts', MODEL_NAME: catalogModel });
      expect(mismatched.status).not.toBe(0);
      expect(mismatched.stderr).toContain('SHA-256');
      expect(existsSync(target)).toBe(false);
      expect(leftovers(models)).toEqual([]);

      const matched = run({
        STT_ENGINE: 'whisper',
        TTS_ENGINE: 'qwen3-tts',
        MODEL_NAME: catalogModel,
        PORTOS_TEST_MODEL_SHA256: JSON.stringify({ [catalogModel]: STUB_WHISPER_SHA256 }),
      });
      expect(matched.status, `${matched.stdout}\n${matched.stderr}`).toBe(0);
      expect(inspectVoiceAsset('whisper', target).state).toBe('verified');
    });

    it('rejects a mismatched curated CoreML zip before extracting, and extracts on match', () => {
      setupWhisperStub();
      const catalogModel = 'ggml-base.en.bin';
      const catalogZip = 'ggml-base.en-encoder.mlmodelc.zip';
      const encoderDir = join(models, 'ggml-base.en-encoder.mlmodelc');
      // Only override the .bin hash so the CoreML zip fails against a mismatched pinned digest.
      const mismatched = run({
        STT_ENGINE: 'whisper',
        TTS_ENGINE: 'qwen3-tts',
        MODEL_NAME: catalogModel,
        INSTALL_COREML: '1',
        FAKE_UNAME_S: 'Darwin',
        PORTOS_TEST_MODEL_SHA256: JSON.stringify({
          [catalogModel]: STUB_WHISPER_SHA256,
          [catalogZip]: '0'.repeat(64),
        }),
      });
      expect(mismatched.status).not.toBe(0);
      expect(mismatched.stderr).toContain('SHA-256');
      expect(readFileSync(log, 'utf8')).not.toContain('extract');
      expect(existsSync(encoderDir)).toBe(false);
      expect(readdirSync(models).filter((f) => f.includes('.part.') || f.includes('.coreml.') || f.endsWith('.zip'))).toEqual([]);

      const matched = run({
        STT_ENGINE: 'whisper',
        TTS_ENGINE: 'qwen3-tts',
        MODEL_NAME: catalogModel,
        INSTALL_COREML: '1',
        FAKE_UNAME_S: 'Darwin',
        PORTOS_TEST_MODEL_SHA256: JSON.stringify({
          [catalogModel]: STUB_WHISPER_SHA256,
          [catalogZip]: STUB_WHISPER_SHA256,
        }),
      });
      expect(matched.status, `${matched.stdout}\n${matched.stderr}`).toBe(0);
      expect(existsSync(join(encoderDir, 'model.mil'))).toBe(true);
    });

    it('rejects a mismatched curated Piper voice before promotion, and promotes on match', () => {
      const catalogVoice = 'en_GB-jenny_dioco-medium';
      const target = join(voices, `${catalogVoice}.onnx`);
      // Real frozen catalog table rejects stub payload before even fetching the sidecar.
      const mismatched = run({ VOICE_NAME: catalogVoice });
      expect(mismatched.status).not.toBe(0);
      expect(mismatched.stderr).toContain('SHA-256');
      expect(existsSync(target)).toBe(false);
      expect(existsSync(`${target}.json`)).toBe(false);
      expect(leftovers(voices)).toEqual([]);

      const matched = run({
        VOICE_NAME: catalogVoice,
        PORTOS_TEST_MODEL_SHA256: JSON.stringify({ [`${catalogVoice}.onnx`]: STUB_ONNX_SHA256 }),
      });
      expect(matched.status, `${matched.stdout}\n${matched.stderr}`).toBe(0);
      expect(inspectVoiceAsset('piper', target).state).toBe('verified');
    });
  });
});

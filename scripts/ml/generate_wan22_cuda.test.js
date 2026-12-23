// test-memo: never — interpreter availability alone cannot prove the media cases ran.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(import.meta.dirname, 'generate_wan22_cuda.py');

// Probe for an interpreter that actually RUNS rather than assuming a name. On
// Windows a box with no Store-installed Python still has `python` on PATH as an
// alias STUB: it exists, exits non-zero, and prints "Python was not found", so a
// name-only choice passes here and then every case dies with an opaque "Command
// failed". Null when there is genuinely none, so the suite skips.
const pyBin = resolveTestPython();
const mediaPython = resolveTestPython({ modules: ['numpy', 'PIL'] });
// ci.yml sets CI_EXPECT_NUMPY_PYTHON after provisioning the NumPy and Pillow venv: fail instead of skipping (#25652).
if (process.env.CI_EXPECT_NUMPY_PYTHON === 'true' && !mediaPython) {
  throw new Error('no NumPy and Pillow capable Python resolved but this CI job expected one (see the numpy venv step in ci.yml)');
}
const runPython = (source, python = pyBin) => execFileSync(python, ['-c', source, script], {
  encoding: 'utf8',
  timeout: 10_000,
});

// Import the runner as a module without executing main(). Every heavy import
// (torch, diffusers) is deferred inside main(), which is what makes this
// possible in a bare interpreter — no CUDA runtime is installed here.
const importRunner = [
  'import importlib.util, sys',
  'from pathlib import Path',
  'script = Path(sys.argv[1])',
  'spec = importlib.util.spec_from_file_location("generate_wan22_cuda", script)',
  'runner = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(runner)',
].join('\n');

describe.skipIf(!pyBin)('generate_wan22_cuda.py', () => {
  // The guard itself is `_checkpoint_index_guard.py`, exercised through
  // generate_minimax_h3_cuda.test.js. What is only true here is that this
  // runner calls it at all — diffusers hands the snapshot straight to
  // accelerate, which has no fixed release for GHSA-4j2p-28q2-5m79, so a
  // missing call is a silent arbitrary-file-read.
  it('screens the snapshot index before diffusers can load it', () => {
    const output = runPython(`${importRunner}\n${[
      'import argparse, json, tempfile, types',
      'with tempfile.TemporaryDirectory() as temp:',
      '    snapshot = Path(temp) / "snapshot"',
      '    snapshot.mkdir()',
      '    (Path(temp) / "outside.safetensors").write_text("not a checkpoint")',
      '    (snapshot / "model.safetensors.index.json").write_text(',
      '        json.dumps({"weight_map": {"layer.weight": "../outside.safetensors"}}))',
      '    sys.modules["huggingface_hub"] = types.SimpleNamespace(',
      '        snapshot_download=lambda **kw: str(snapshot))',
      '    def unreachable(*a, **kw):',
      '        raise AssertionError("diffusers reached with an unsafe checkpoint index")',
      '    sys.modules["torch"] = types.SimpleNamespace(cuda=types.SimpleNamespace(',
      '        is_available=unreachable), float32="f32", bfloat16="bf16", Generator=unreachable)',
      '    sys.modules["diffusers"] = types.SimpleNamespace(',
      '        AutoencoderKLWan=types.SimpleNamespace(from_pretrained=unreachable),',
      '        WanPipeline=types.SimpleNamespace(from_pretrained=unreachable))',
      '    runner.parse_args = lambda: argparse.Namespace(',
      '        model_repo="example/wan", model_revision="main", prompt="p", negative_prompt="",',
      '        width=640, height=640, num_frames=41, fps=24, steps=8, guidance=5.0, seed=1,',
      '        output=str(Path(temp) / "out.mp4"))',
      '    try:',
      '        runner.main()',
      '    except ValueError as exc:',
      '        assert "escapes its component directory" in str(exc), exc',
      '        print("rejected before loading")',
      '    else:',
      '        raise AssertionError("Unsafe index reached the loader")',
    ].join('\n')}`);
    expect(output.trim()).toBe('rejected before loading');
  });
});

describe.skipIf(!mediaPython)('Wan 2.2 CUDA frame encoding', () => {
  it('streams float arrays, noncontiguous uint8 arrays and PIL frames as RGB24', () => {
    runPython(`${importRunner}
import subprocess, tempfile
from unittest.mock import patch
import numpy as np
from PIL import Image

spawn = subprocess.Popen
def capture(command, **kwargs):
    assert command == [
        "C:/Program Files/FFmpeg/bin/ffmpeg.exe", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", "2x2", "-framerate", "23.5",
        "-i", "pipe:0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        str(output),
    ], command
    script = "import pathlib, sys; pathlib.Path(sys.argv[1]).write_bytes(sys.stdin.buffer.read())"
    return spawn([sys.executable, "-c", script, str(output)], **kwargs)

with tempfile.TemporaryDirectory() as temp, patch.object(runner.subprocess, "Popen", capture):
    output = Path(temp) / "video file.mp4"
    floats = np.tile(np.array([0, 0.5, 1], dtype=np.float32), (2, 2, 1))
    integers = np.arange(12, dtype=np.uint8).reshape(2, 2, 3)[:, ::-1]
    image = Image.new("RGBA", (2, 2), (4, 5, 6, 7))
    runner.encode_video([floats, integers, image], output, 23.5, "C:/Program Files/FFmpeg/bin/ffmpeg.exe")
    assert output.read_bytes() == bytes([0, 127, 255] * 4 + [3, 4, 5, 0, 1, 2, 9, 10, 11, 6, 7, 8] + [4, 5, 6] * 4)
`, mediaPython);
  });

  it('reports stderr when FFmpeg quits before consuming the frames', () => {
    runPython(`${importRunner}
import subprocess
from unittest.mock import patch
import numpy as np

spawn = subprocess.Popen
def fail(_command, **kwargs):
    script = "import sys; sys.stderr.write('encoder failed'); sys.exit(7)"
    return spawn([sys.executable, "-c", script], **kwargs)

with patch.object(runner.subprocess, "Popen", fail):
    try:
        runner.encode_video([np.zeros((256, 256, 3), dtype=np.uint8)], Path("unused.mp4"), 24, "ffmpeg")
    except RuntimeError as error:
        assert str(error) == "Wan 2.2 FFmpeg exited with status 7: encoder failed", error
    else:
        raise AssertionError("Expected the encoder error")
`, mediaPython);
  });
});

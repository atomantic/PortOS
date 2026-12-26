import { importRunner, pyBin, runPython } from './generate_ltx2.test.fixture.js';
import { describe, expect, it } from 'vitest';

describe.skipIf(!pyBin)('generate_ltx2.py block streaming (#6499)', () => {
  const GB = 1024 * 1024 * 1024;
  const runJson = (body) => JSON.parse(runPython(`${importRunner}\n${body.join('\n')}`));

  // Pipeline stand-ins for _accepts_kwarg's inspection. A bare **kwargs
  // catch-all must NOT count as support — mirrors _accepts_kwarg's own
  // contract (checked separately by that function's own tests above), so a
  // real pin whose wrapper merely swallows the kwarg without forwarding it
  // is not misreported as capable.
  const STREAMING_PIPELINE = [
    'runner.configure_prompt_encode_policy = lambda active: None',
    'class StreamingPipe:',
    '    def __init__(self, model_dir, low_ram_streaming=False, **kw):',
    '        self.model_dir = model_dir',
  ];
  const RESIDENT_ONLY_PIPELINE = [
    'class ResidentOnlyPipe:',  // e.g. RetakePipeline at the pins this bridge targets
    '    def __init__(self, model_dir, **kw):',
    '        self.model_dir = model_dir',
  ];

  it('filters optional constructor flags at the process boundary without masking required arguments', () => {
    const result = runJson([
      'import contextlib, io, json',
      'class StrictExtendPipe:',
      '    def __init__(self, model_dir):',
      '        self.model_dir = model_dir',
      'class StreamingTextImagePipe:',
      '    def __init__(self, model_dir, *, low_ram_streaming=False, gemma_model_id=None):',
      '        self.model_dir = model_dir',
      '        self.low_ram_streaming = low_ram_streaming',
      '        self.gemma_model_id = gemma_model_id',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    strict = runner.build_pipeline_options(StrictExtendPipe, "extend", {"low_ram_streaming": True})',
      '    streaming = runner.build_pipeline_options(StreamingTextImagePipe, "one-stage", {"low_ram_streaming": True})',
      'StrictExtendPipe(model_dir="model", **strict)',
      'required_failure = False',
      'try:',
      '    StrictExtendPipe(**strict)',
      'except TypeError:',
      '    required_failure = True',
      'print(json.dumps({"strict": strict, "streaming": streaming, "requiredFailure": required_failure, "stderr": err.getvalue()}))',
    ]);
    expect(result.strict).toEqual({});
    expect(result.streaming).toEqual({ low_ram_streaming: true });
    expect(result.requiredFailure).toBe(true);
    expect(result.stderr).toContain('Skipping unsupported optional constructor option(s) for extend: low_ram_streaming');
  });

  // ── resolve_streaming_policy: pure, no MLX/IO ───────────────────────────
  it('resident always resolves inactive, whatever the pipeline supports', () => {
    const result = runJson([
      'import json',
      `print(json.dumps({`,
      `    "supported": runner.resolve_streaming_policy("resident", 8 * ${GB}, True),`,
      `    "unsupported": runner.resolve_streaming_policy("resident", 8 * ${GB}, False),`,
      `}))`,
    ]);
    expect(result.supported).toEqual({ requestedMode: 'resident', active: false, supports: true, reason: null });
    expect(result.unsupported).toEqual({ requestedMode: 'resident', active: false, supports: false, reason: null });
  });

  it('an explicit stream request resolves active on a supported pipeline', () => {
    const result = runJson([
      'import json',
      `print(json.dumps(runner.resolve_streaming_policy("stream", 8 * ${GB}, True)))`,
    ]);
    expect(result).toEqual({ requestedMode: 'stream', active: true, supports: true, reason: null });
  });

  it('an explicit stream request resolves inactive with a reason on an unsupported pipeline', () => {
    const result = runJson([
      'import json',
      `print(json.dumps(runner.resolve_streaming_policy("stream", 8 * ${GB}, False)))`,
    ]);
    expect(result.active).toBe(false);
    expect(result.supports).toBe(false);
    expect(result.reason).toMatch(/no streaming parameter/);
  });

  it.each([
    ['at the ceiling', 24 * GB, true],
    ['well below the ceiling', 4 * GB, true],
    ['just above the ceiling', 24 * GB + 1, false],
    ['well above the ceiling', 128 * GB, false],
  ])('auto on a supported pipeline resolves %s', (_label, bytes, expectedActive) => {
    const result = runJson([
      'import json',
      `print(json.dumps(runner.resolve_streaming_policy("auto", ${bytes}, True)))`,
    ]);
    expect(result.requestedMode).toBe('auto');
    expect(result.active).toBe(expectedActive);
    expect(result.reason === null).toBe(expectedActive);
  });

  it('auto stays resident (not fatal) when physical memory is unknown', () => {
    const result = runJson([
      'import json',
      'print(json.dumps(runner.resolve_streaming_policy("auto", None, True)))',
    ]);
    expect(result).toEqual({
      requestedMode: 'auto', active: false, supports: true,
      reason: 'physical memory unknown — remaining resident',
    });
  });

  it('auto stays resident (not fatal) on an unsupported pipeline', () => {
    const result = runJson([
      'import json',
      `print(json.dumps(runner.resolve_streaming_policy("auto", 8 * ${GB}, False)))`,
    ]);
    expect(result.active).toBe(false);
    expect(result.reason).toMatch(/no streaming parameter/);
  });

  // ── configure_streaming_policy: installs the policy, refuses when needed ──
  it('refuses an explicit stream request BEFORE any pipeline is constructed', () => {
    const output = runPython(`${importRunner}\n${[
      ...RESIDENT_ONLY_PIPELINE,
      'from types import SimpleNamespace',
      'runner.physical_memory_bytes = lambda: 8 * 1024 ** 3',
      'args = SimpleNamespace(streaming_mode="stream")',
      'try:',
      '    runner.configure_streaming_policy(args, ResidentOnlyPipe, "extend")',
      'except SystemExit as exc:',
      '    print(str(exc))',
      'else:',
      '    raise AssertionError("an unsupportable stream request was accepted")',
    ].join('\n')}`);
    expect(output).toMatch(/--streaming-mode stream was requested/);
    expect(output).toMatch(/extend pipeline/);
    expect(output).toMatch(/before loading weights/);
  });

  it('reports a dropped constructor option when auto streaming meets an unsupported pipeline', () => {
    const result = runJson([
      ...RESIDENT_ONLY_PIPELINE,
      'import contextlib, io, json',
      'from types import SimpleNamespace',
      'runner.physical_memory_bytes = lambda: 8 * 1024 ** 3',
      'args = SimpleNamespace(streaming_mode="auto")',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    policy = runner.configure_streaming_policy(args, ResidentOnlyPipe, "extend")',
      '    options = runner._pipeline_optional_kwargs(ResidentOnlyPipe, "extend", policy)',
      'print(json.dumps({"policy": policy, "options": options, "stderr": err.getvalue()}))',
    ]);
    expect(result.policy.active).toBe(false);
    expect(result.policy.supports).toBe(false);
    expect(result.options).toEqual({});
    expect(result.stderr).toContain('Skipping unsupported optional constructor option(s) for extend: low_ram_streaming');
  });

  it('reports an enabled STATUS line and installs the policy for the reassert path', () => {
    const result = runJson([
      ...STREAMING_PIPELINE,
      'import contextlib, io, json',
      'from types import SimpleNamespace',
      `runner.physical_memory_bytes = lambda: 4 * ${GB}`,
      'args = SimpleNamespace(streaming_mode="auto")',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    policy = runner.configure_streaming_policy(args, StreamingPipe, "one-stage")',
      'print(json.dumps({"policy": policy, "stored": runner._STREAMING_POLICY, "stderr": err.getvalue()}))',
    ]);
    expect(result.policy).toEqual({ requestedMode: 'auto', active: true, supports: true, reason: null });
    expect(result.stored).toEqual(result.policy);
    expect(result.stderr.trim()).toBe('STATUS:Block streaming enabled — transformer blocks stream from disk');
  });

  it('a plain resident request installs the policy silently (no streaming STATUS noise)', () => {
    const result = runJson([
      ...STREAMING_PIPELINE,
      'import contextlib, io, json',
      'from types import SimpleNamespace',
      'runner.physical_memory_bytes = lambda: None',
      'args = SimpleNamespace(streaming_mode="resident")',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    policy = runner.configure_streaming_policy(args, StreamingPipe, "one-stage")',
      'print(json.dumps({"policy": policy, "stderr": err.getvalue()}))',
    ]);
    expect(result.policy).toEqual({ requestedMode: 'resident', active: false, supports: true, reason: null });
    expect(result.stderr.trim()).toBe('');
  });

  // ── reassert_mlx_cache_policy must not undo the streamer's zero-cache ────
  it('keeps the allocator cache pinned at zero on every reassert while streaming', () => {
    const result = runJson([
      'import sys, types, json',
      'CALLS = []',
      'core = types.ModuleType("mlx.core")',
      'core.set_cache_limit = lambda n: CALLS.append(n)',
      'pkg = types.ModuleType("mlx")',
      'pkg.core = core',
      'sys.modules["mlx"] = pkg',
      'sys.modules["mlx.core"] = core',
      // A non-zero resident policy is still installed — reassert must NOT fall
      // back to it while streaming is active, or the streamer's own
      // BasePipeline.__init__ zero-cache policy is silently undone.
      'runner._MLX_CACHE_POLICY = {"limitMb": 8192, "source": "derived"}',
      'runner._STREAMING_POLICY = {"active": True}',
      'runner.reassert_mlx_cache_policy()',
      'runner.reassert_mlx_cache_policy()',
      'print(json.dumps(CALLS))',
    ]);
    expect(result).toEqual([0, 0]);
  });

  it('reasserts the resident ceiling as before when streaming is not active', () => {
    const result = runJson([
      'import sys, types, json',
      'CALLS = []',
      'core = types.ModuleType("mlx.core")',
      'core.set_cache_limit = lambda n: CALLS.append(n)',
      'pkg = types.ModuleType("mlx")',
      'pkg.core = core',
      'sys.modules["mlx"] = pkg',
      'sys.modules["mlx.core"] = core',
      'runner._MLX_CACHE_POLICY = {"limitMb": 8192, "source": "derived"}',
      'runner._STREAMING_POLICY = {"active": False}',
      'runner.reassert_mlx_cache_policy()',
      'print(json.dumps(CALLS))',
    ]);
    expect(result).toEqual([8192 * 1024 * 1024]);
  });

  // ── LoRA-adapter preflight — refuse before Stage 1, not at the Stage 1→2
  // swap (#6499 acceptance: reject an unsupported streaming/LoRA combination
  // before a costly render) ────────────────────────────────────────────────
  it('is a no-op when streaming is not active, whatever the model dir holds', () => {
    const output = runPython(`${importRunner}\n${[
      'import tempfile',
      'from types import SimpleNamespace',
      'with tempfile.TemporaryDirectory() as temp:',
      '    pipe = SimpleNamespace(model_dir=temp, _distilled_lora="x.safetensors", _distilled_lora_strength=1.0)',
      '    runner._refuse_if_streaming_distilled_adapter_missing(pipe, False)',
      'print("ok")',
    ].join('\n')}`);
    expect(output.trim()).toBe('ok');
  });

  it('refuses when streaming needs the pre-fused distilled transformer and none is present', () => {
    const output = runPython(`${importRunner}\n${[
      'import tempfile',
      'from types import SimpleNamespace',
      'with tempfile.TemporaryDirectory() as temp:',
      '    pipe = SimpleNamespace(model_dir=temp, _distilled_lora="x.safetensors", _distilled_lora_strength=1.0)',
      '    try:',
      '        runner._refuse_if_streaming_distilled_adapter_missing(pipe, True)',
      '    except SystemExit as exc:',
      '        print(str(exc))',
      '    else:',
      '        raise AssertionError("a missing pre-fused transformer was accepted")',
    ].join('\n')}`);
    expect(output).toMatch(/pre-fused transformer-distilled\*\.safetensors/);
    expect(output).toMatch(/before Stage 1 renders/);
  });

  it('passes when the pre-fused distilled transformer is present at default strength', () => {
    const output = runPython(`${importRunner}\n${[
      'import tempfile',
      'from pathlib import Path',
      'from types import SimpleNamespace',
      'with tempfile.TemporaryDirectory() as temp:',
      '    (Path(temp) / "transformer-distilled-1.1.safetensors").write_text("x")',
      '    pipe = SimpleNamespace(model_dir=temp, _distilled_lora="x.safetensors", _distilled_lora_strength=1.0)',
      '    runner._refuse_if_streaming_distilled_adapter_missing(pipe, True)',
      'print("ok")',
    ].join('\n')}`);
    expect(output.trim()).toBe('ok');
  });

  it('at a non-default LoRA strength, refuses when the distilled LoRA file is missing and passes when present', () => {
    const output = runPython(`${importRunner}\n${[
      'import tempfile',
      'from pathlib import Path',
      'from types import SimpleNamespace',
      'with tempfile.TemporaryDirectory() as temp:',
      '    pipe = SimpleNamespace(model_dir=temp, _distilled_lora="adapter.safetensors", _distilled_lora_strength=0.7)',
      '    try:',
      '        runner._refuse_if_streaming_distilled_adapter_missing(pipe, True)',
      '    except SystemExit as exc:',
      '        missing_msg = str(exc)',
      '    else:',
      '        raise AssertionError("a missing distilled LoRA was accepted")',
      '    (Path(temp) / "adapter.safetensors").write_text("x")',
      '    runner._refuse_if_streaming_distilled_adapter_missing(pipe, True)',
      '    print(missing_msg)',
    ].join('\n')}`);
    expect(output).toMatch(/LoRA strength 0\.7/);
    expect(output).toMatch(/before Stage 1 renders/);
  });

  // ── report_streaming_policy: the persisted record, incl. peak memory ────
  it('reports nothing when no render ever resolved a streaming policy', () => {
    const output = runPython(`${importRunner}\n${[
      'runner._STREAMING_POLICY = {}',
      'runner._STREAMING_PIPELINE_LABEL = None',
      'runner.report_streaming_policy()',
      'print("done")',
    ].join('\n')}`);
    expect(output.trim()).toBe('done');
  });

  // report_streaming_policy reports on stderr, as does the MLX-cache policy report above.
  it('reports the resident case with no peak-memory reading', () => {
    const result = runJson([
      'import contextlib, io, json',
      'runner._STREAMING_POLICY = {"requestedMode": "auto", "active": False, "supports": True, "reason": "physical memory is above the 24 GiB auto-stream ceiling"}',
      'runner._STREAMING_PIPELINE_LABEL = "one-stage"',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    runner.report_streaming_policy()',
      'print(json.dumps({"stderr": err.getvalue()}))',
    ]);
    const report = JSON.parse(result.stderr.trim().replace(/^STREAMPOLICY:/, ''));
    expect(report).toEqual({
      pipeline: 'one-stage', requestedMode: 'auto', active: false, supports: true,
      reason: 'physical memory is above the 24 GiB auto-stream ceiling',
      encodePolicy: { mode: 'resident', calls: 0 },
    });
    expect(report.peakMb).toBeUndefined();
  });

  it('reports peak MLX memory when streaming was active — the number a smaller-hardware claim is backed by', () => {
    const result = runJson([
      'import sys, types, contextlib, io, json',
      'core = types.ModuleType("mlx.core")',
      'core.get_peak_memory = lambda: 512 * 1024 * 1024',
      'pkg = types.ModuleType("mlx")',
      'pkg.core = core',
      'sys.modules["mlx"] = pkg',
      'sys.modules["mlx.core"] = core',
      'runner._STREAMING_POLICY = {"requestedMode": "stream", "active": True, "supports": True, "reason": None}',
      'runner._STREAMING_PIPELINE_LABEL = "ic-lora"',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    runner.report_streaming_policy()',
      'print(json.dumps({"stderr": err.getvalue()}))',
    ]);
    const report = JSON.parse(result.stderr.trim().replace(/^STREAMPOLICY:/, ''));
    expect(report.pipeline).toBe('ic-lora');
    expect(report.active).toBe(true);
    expect(report.peakMb).toBe(512);
  });

  it('reports without a peak-memory reading when MLX is unavailable, rather than failing the report', () => {
    const result = runJson([
      'import sys, contextlib, io, json',
      'sys.modules["mlx"] = None',
      'sys.modules.pop("mlx.core", None)',
      'runner._STREAMING_POLICY = {"requestedMode": "stream", "active": True, "supports": True, "reason": None}',
      'runner._STREAMING_PIPELINE_LABEL = "ic-lora"',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    runner.report_streaming_policy()',
      'print(json.dumps({"stderr": err.getvalue()}))',
    ]);
    const report = JSON.parse(result.stderr.trim().replace(/^STREAMPOLICY:/, ''));
    expect(report.active).toBe(true);
    expect(report.peakMb).toBeUndefined();
  });

  it('parses --streaming-mode and defaults it to auto', () => {
    const out = runPython(`${importRunner}\n${[
      'import sys',
      'base = ["generate_ltx2.py", "--mode", "text", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m"]',
      'sys.argv = base',
      'print(runner.parse_args().streaming_mode)',
      'sys.argv = base + ["--streaming-mode", "stream"]',
      'print(runner.parse_args().streaming_mode)',
      'sys.argv = base + ["--streaming-mode", "resident"]',
      'print(runner.parse_args().streaming_mode)',
    ].join('\n')}`);
    expect(out.trim().split(/\r?\n/).map((l) => l.trimEnd())).toEqual(['auto', 'stream', 'resident']);
  });
});

// #20707 moved the LTX-2.5 runtime to upstream dgrauet/ltx-2-mlx 0.18, whose
// API differs from the retired fork in the places below. Stdlib-only doubles.
describe.skipIf(!pyBin)('generate_ltx2.py upstream LTX-2.5 runtime seams (#20707)', () => {
  it('builds image conditioning through the 0.18 classmethods and the older constructor alike', () => {
    const output = runPython(`${importRunner}
from dataclasses import dataclass
@dataclass(frozen=True)
class Upstream:
    path: str
    strength: float
    binding: tuple
    @classmethod
    def at(cls, path, frame_idx, strength):
        return cls(path, strength, ("replace" if frame_idx == 0 else "guide", frame_idx))
    @classmethod
    def guide(cls, path, frame_idx, strength):
        return cls(path, strength, ("guide", frame_idx))
@dataclass(frozen=True)
class Legacy:
    path: str
    frame_idx: int
    strength: float
print(runner._image_conditioning_input(Upstream, "a.png", 0, 0.5).binding)
print(runner._image_conditioning_input(Upstream, "b.png", 40, 1.0, binding="guide").binding)
print(runner._image_conditioning_input(Legacy, "a.png", 0, 0.5))
try:
    runner._image_conditioning_input(Legacy, "b.png", 40, 1.0, binding="guide")
except SystemExit as exc:
    print("refused", "guide" in str(exc))
`);
    expect(output.trim().split(/\r?\n/)).toEqual([
      "('replace', 0)", "('guide', 40)", "Legacy(path='a.png', frame_idx=0, strength=0.5)", 'refused True',
    ]);
  });

  it('refuses a retired-layout LTX-2.5 pack only on a runtime that cannot read it', () => {
    const output = runPython(`${importRunner}
import json, tempfile
class Upstream: pass
class Fork:
    def _text_encoder_source(self): pass
with tempfile.TemporaryDirectory() as tmp:
    pack = Path(tmp)
    (pack / "text_encoder").mkdir()
    (pack / "text_encoder" / "config.json").write_text(json.dumps({"model_type": "gemma4"}))
    runner.refuse_retired_ltx25_pack(str(pack), Fork)
    try:
        runner.refuse_retired_ltx25_pack(str(pack), Upstream)
    except SystemExit as exc:
        print("refused", "dgrauet/ltx-2.5-mlx-q8" in str(exc))
    (pack / "text_encoder.safetensors").write_text("")
    runner.refuse_retired_ltx25_pack(str(pack), Upstream)
    runner.refuse_retired_ltx25_pack("dgrauet/ltx-2.5-mlx-q8", Upstream)
print("ok")
`);
    expect(output.trim().split(/\r?\n/)).toEqual(['refused True', 'ok']);
  });

  it('refuses a substituted conditioner without either legacy or native loader seam', () => {
    const output = runPython(`${importRunner}
import sys, types
for name in ("ltx_pipelines_mlx", "ltx_pipelines_mlx.utils"):
    sys.modules[name] = types.ModuleType(name)
blocks = types.ModuleType("ltx_pipelines_mlx.utils.blocks")
blocks.PromptEncoder = type("PromptEncoder", (), {})
sys.modules["ltx_pipelines_mlx.utils.blocks"] = blocks
try:
    runner.install_ltx25_encoder_override(Path("shim"))
except SystemExit as exc:
    print("refused", "stock text encoder" in str(exc))
`);
    expect(output.trim()).toBe('refused True');
  });

  // Mirrors upstream BasePipeline._check_teacache_supported at 6a25c29
  // (_base.py L353-370): ValueError when TeaCache is requested on a 2.5 pack.
  // ltx25_guard_probe.test.js runs the REAL guard when a pinned venv exists.
  it('drops TeaCache before sampling when the pin would refuse it, and keeps it otherwise', () => {
    const output = runPython(`${importRunner}
import argparse, contextlib, io, sys, types
GUARD = "TeaCache is calibrated for LTX-2.3 only; its polynomial does not transfer to 2.5 packs."
class Pipe:
    def __init__(self, is_25):
        self._is_25 = is_25
    def _check_teacache_supported(self, enable_teacache):
        if enable_teacache and self._is_25:
            raise ValueError(GUARD)
    def generate_and_save(self, prompt, *, enable_teacache=False, teacache_thresh=None):
        self._check_teacache_supported(enable_teacache)
args = argparse.Namespace(speed_profile="fast", steps=8, stage2_steps=3, cfg_scale=1.0, teacache=True,
                          teacache_thresh=None)
err = io.StringIO()
with contextlib.redirect_stderr(err):
    runner.speed_profile_begin(args)
    refused = runner._two_stage_teacache_kwargs(Pipe(True).generate_and_save, args)
    Pipe(True).generate_and_save("p", **refused)
    degraded = list(runner._SPEED_PROFILE_REPORT["degraded"])
    runner.speed_profile_begin(args)
    allowed = runner._two_stage_teacache_kwargs(Pipe(False).generate_and_save, args)
print(refused, degraded, allowed)
print("dropped" in err.getvalue() and GUARD in err.getvalue())
sys.modules["ltx_pipelines_mlx"] = types.ModuleType("ltx_pipelines_mlx")
generation = types.ModuleType("ltx_pipelines_mlx.utils.generation")
generation.is_ltx25_pack = lambda model_dir: model_dir == "pack-25"
sys.modules["ltx_pipelines_mlx.utils"] = types.ModuleType("ltx_pipelines_mlx.utils")
sys.modules["ltx_pipelines_mlx.utils.generation"] = generation
retake = types.SimpleNamespace(model_dir="pack-25", _check_teacache_supported=lambda enabled: None)
print(runner.teacache_refusal(retake) is not None, runner.teacache_refusal(types.SimpleNamespace(model_dir="pack-23")))
`);
    expect(output.trim().split(/\r?\n/)).toEqual([
      "{} ['teacache'] {'enable_teacache': True}", 'True', 'True None',
    ]);
  });

  it('routes fflf to guide-bound two-stage images when the keyframe pipeline is gone', () => {
    const output = runPython(`${importRunner}
import sys, types, tempfile
calls = {}
class ICI:
    @classmethod
    def guide(cls, path, frame_idx, strength):
        return ("guide", Path(path).name, frame_idx, strength)
class TwoStage:
    def __init__(self, model_dir, dev_transformer, distilled_lora, distilled_lora_strength, gemma_model_id=None):
        self.model_dir = model_dir
        calls["init"] = (dev_transformer, distilled_lora)
    def generate_and_save(self, prompt, output_path, height=0, width=0, num_frames=0, *, frame_rate, seed=0,
                          stage1_steps=None, stage2_steps=None, cfg_scale=3.0, images=None, refine_audio=False):
        calls["gen"] = dict(images=images, refine_audio=refine_audio, stage1_steps=stage1_steps, frame_rate=frame_rate)
        return output_path
pkg = types.ModuleType("ltx_pipelines_mlx"); pkg.TI2VidTwoStagesPipeline = TwoStage
sys.modules["ltx_pipelines_mlx"] = pkg
runner._import_image_conditioning_input = lambda: ICI
runner._run_with_ltx_stepwise_preview = lambda pipe, args, render: render()
runner.configure_streaming_policy = lambda args, cls, label: {"active": False, "requestedMode": "resident"}
runner._apply_user_loras = lambda pipe, specs: None
runner.bind_output_fps = lambda pipe, fps: None
with tempfile.TemporaryDirectory() as tmp:
    a, b = Path(tmp) / "a.png", Path(tmp) / "b.png"
    a.write_text(""); b.write_text("")
    (Path(tmp) / runner.DISTILLED_LORA_25).write_text("")
    args = types.SimpleNamespace(mode="fflf", prompt="p", output="o.mp4", model=tmp, image=str(a), last_image=str(b),
        keyframes_json=None, num_frames=41, height=320, width=512, seed=1, steps=None, stage2_steps=None,
        cfg_scale=None, fps=24.0, dev_transformer=None, distilled_lora=None, lora_strength=1.0, gemma=None,
        user_lora_specs=[], streaming_mode="resident")
    runner.run_fflf(args)
print(calls["gen"]["images"])
print(calls["gen"]["refine_audio"], calls["gen"]["stage1_steps"], calls["gen"]["frame_rate"])
`);
    expect(output.trim().split(/\r?\n/).filter((line) => !line.startsWith('STATUS:') && !line.startsWith('STAGE:'))).toEqual([
      "[('guide', 'a.png', 0, 1.0), ('guide', 'b.png', 40, 1.0)]",
      'True None 24.0',
    ]);
  });
});

it.skipIf(!pyBin)('skips supported audio decoding and fails explicitly if Diffusion weights are absent', () => {
  expect(runPython(`${importRunner}
from types import SimpleNamespace
from tempfile import TemporaryDirectory
with TemporaryDirectory() as directory:
    args = SimpleNamespace(no_audio=True, video_decoder="diffusion")
    pipe = SimpleNamespace(model_dir=directory, generate_audio=True, video_decoder="conv")
    try:
        runner._configure_video_output(pipe, args)
    except SystemExit as err:
        assert "diffusion VAE weights" in str(err)
    else:
        raise AssertionError("Missing diffusion weights accepted")
    (Path(directory) / "vae_decoder_av.safetensors").touch()
    runner._configure_video_output(pipe, args)
    assert pipe.video_decoder == "diffusion"
    assert pipe.generate_audio is False and args.native_silent_video
    old_args = SimpleNamespace(no_audio=True)
    runner._configure_video_output(SimpleNamespace(), old_args)
    assert not hasattr(old_args, "native_silent_video")
print("ok")
`)).toContain('ok');
});

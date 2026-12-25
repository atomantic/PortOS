import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS } from '../../server/lib/testHelper.js';
import { importRunner, pyBin, runPython, script } from './generate_ltx2.test.fixture.js';

describe.skipIf(!pyBin)('generate_ltx2.py', () => {
  it('reports local pipeline loading as status without marking generation complete', () => {
    const source = readFileSync(script, 'utf8');
    expect(source.match(/emit_status\("Loaded"\)/g)).toHaveLength(8);
    expect(source).not.toMatch(/emit_stage\(1, 1, 1, "Loaded"\)/);
  });

  it('routes pre-distilled text and image jobs through the distilled 8/3 pipeline without CFG', () => {
    runPython(`${importRunner}
from unittest.mock import patch
class Pipeline:
    def __init__(self, **kwargs):
        assert kwargs["model_dir"] == "example"
        assert kwargs["gemma_model_id"] == "gemma"
    def generate_and_save(self, *, frame_rate, **kwargs):
        assert frame_rate == 24
        assert kwargs["stage1_steps"] == 8 and kwargs["stage2_steps"] == 3
        assert kwargs["prompt"] == "toy boat"
        assert "cfg_scale" not in kwargs
        assert kwargs.get("image") == args.image
        return "example.mp4"
sys.argv = ["bridge", "--mode", "text", "--distilled", "--prompt", "toy boat", "--model", "example", "--gemma", "gemma", "--output", "example.mp4", "--cfg-scale", "1"]
args = runner.parse_args()
args.user_lora_specs = []
with patch.object(runner, "_resolve_pipeline", return_value=Pipeline) as resolve, patch.object(runner, "configure_streaming_policy", return_value={"requestedMode":"resident","active":False}), patch.object(runner, "_apply_user_loras"), patch.object(runner, "bind_output_fps"), patch.object(runner, "_run_with_ltx_stepwise_preview", side_effect=lambda pipe, args, render: render()):
    assert runner.run_text(args) == "example.mp4"
    resolve.assert_called_once_with("DistilledPipeline")
    args.mode, args.image = "image", "/fixture.png"
    assert runner.run_distilled(args) == "example.mp4"
`);
  });

  it('restores A2V adapter and image-rate hooks on failure or cancellation while preserving prompt and audio arguments', () => {
    runPython(`${importRunner}
import ltx_runtime_lora as adapters
import tempfile
from unittest.mock import patch
for error, specs in ((RuntimeError, []), (KeyboardInterrupt, [("example.safetensors", 0.7)])):
    captured = []
    class Pipeline:
        def __init__(self, **kwargs):
            self.dit = None
            self._loaded = True
            captured.append(self)
        def _load_transformer_with_optional_streaming(self, path):
            raise AssertionError("No weights should load in this fixture")
        def generate_and_save(self, **kwargs):
            assert kwargs["prompt"] == "  A paper singer.  "
            assert kwargs["audio_path"] == "synthetic.wav"
            assert kwargs["stage1_steps"] == 30 and kwargs["stage2_steps"] is None
            assert kwargs["cfg_scale"] == 3.0
            assert runner._A2V_TC_CONFIG["enable"] is False
            raise error("injected failure")
    sys.argv = ["bridge", "--mode", "a2v", "--prompt", "  A paper singer.  ", "--model", "example", "--output", "example.mp4", "--audio", "synthetic.wav", "--steps", "30", "--cfg-scale", "3", "--no-teacache"]
    args = runner.parse_args()
    args.user_lora_specs = specs
    runner._A2V_TC_PATCH_OK = True
    restored = []
    statuses = []
    with patch.object(runner, "emit_status", side_effect=statuses.append), patch.object(runner, "_resolve_pipeline", return_value=Pipeline), \
         patch.object(runner, "configure_streaming_policy", return_value={"active": False}), \
         patch.object(runner, "_pipeline_optional_kwargs", return_value={}), \
         patch.object(runner, "_prefer_distilled_lora"), \
         patch.object(runner, "_refuse_if_streaming_distilled_adapter_missing"), \
         patch.object(runner, "a2v_audio_covering_clip", return_value=("synthetic.wav", 0.0, None)), \
         patch.object(runner, "_patch_a2v_image_conditioning_rate", return_value=lambda: restored.append(True)), \
         patch.object(runner, "_run_with_ltx_stepwise_preview", side_effect=lambda pipe, args, run: run()):
        try:
            runner.run_a2v(args)
            raise AssertionError("Failure was swallowed")
        except error:
            pass
    assert restored == [True]
    assert ("Applying 1 user LoRA(s): example.safetensors@0.7" in statuses) == bool(specs)
    assert captured[0].dit is None and captured[0]._loaded is False
    assert "_pending_loras" not in captured[0].__dict__
    assert "_load_transformer_with_optional_streaming" not in captured[0].__dict__
`);
  });

  it('exports the requested DiT compute dtype unless the environment already sets one', () => {
    runPython(`${importRunner}
import os
from types import SimpleNamespace
from unittest.mock import patch
with patch.dict(os.environ, {}, clear=True):
    runner.configure_compute_dtype(SimpleNamespace(compute_dtype="float16"))
    assert os.environ["LTX2_COMPUTE_DTYPE"] == "float16"
with patch.dict(os.environ, {"LTX2_COMPUTE_DTYPE": "float32"}, clear=True):
    runner.configure_compute_dtype(SimpleNamespace(compute_dtype="float16"))
    assert os.environ["LTX2_COMPUTE_DTYPE"] == "float32"
with patch.dict(os.environ, {}, clear=True):
    runner.configure_compute_dtype(SimpleNamespace(compute_dtype=None))
    assert "LTX2_COMPUTE_DTYPE" not in os.environ
`);
  });

  it('passes guided image steps through to the two-stage pipeline', () => {
    runPython(`${importRunner}
from unittest.mock import patch
class Pipeline:
    def __init__(self, **kwargs): pass
    def generate_and_save(self, **kwargs):
        assert kwargs["stage1_steps"] == 30 and kwargs["stage2_steps"] is None
        assert kwargs["cfg_scale"] == 3.0 and kwargs["image"] == "frame.png"
        return "example.mp4"
sys.argv = ["bridge", "--mode", "image", "--prompt", "a scene", "--model", "example", "--output", "example.mp4", "--image", "frame.png", "--steps", "30", "--cfg-scale", "3"]
args = runner.parse_args()
args.user_lora_specs = []
with patch.object(runner, "_resolve_pipeline", return_value=Pipeline), \\
     patch.object(runner, "configure_streaming_policy", return_value={"active": False}), \\
     patch.object(runner, "_pipeline_optional_kwargs", return_value={}), \\
     patch.object(runner, "_prefer_distilled_lora"), patch.object(runner, "_refuse_if_streaming_distilled_adapter_missing"), \\
     patch.object(runner, "_apply_user_loras"), patch.object(runner, "bind_output_fps"), \\
     patch.object(runner, "_two_stage_teacache_kwargs", return_value={}), \\
     patch.object(runner, "_image_conditioning_kwargs", return_value={"image": "frame.png"}), \\
     patch.object(runner, "_rate_kwargs", return_value={}), \\
     patch.object(runner, "_run_with_ltx_stepwise_preview", side_effect=lambda pipe, args, run: run()):
    assert runner.run_image(args) == "example.mp4"
`);
  });

  // #22207: the two-stage pipeline prints one tqdm bar per sampler pass, so the
  // runner reports both passes as one whole-render progression. The fake pin has
  // the same seams as the real ones: loops imported into ti2vid_two_stages, a
  // tqdm global in utils.samplers and STAGE_2_SIGMAS in the scheduler.
  const twoStagePassRun = ({ stage2Table = '[0.9, 0.7, 0.4, 0.0]', stage2Steps = '' } = {}) => `${importRunner}
import contextlib, io, json, types
from unittest.mock import patch
def module(name, **attrs):
    mod = types.ModuleType(name)
    mod.__path__ = []
    mod.__dict__.update(attrs)
    sys.modules[name] = mod
    return mod
samplers = module("ltx_pipelines_mlx.utils.samplers", tqdm=lambda steps, **kw: iter(steps))
def guided_denoise_loop(*, sigmas, **kw):
    return [pair for pair in samplers.tqdm(list(zip(sigmas[:-1], sigmas[1:])), desc="Denoising (guided)")]
def denoise_loop(*, sigmas, **kw):
    return [pair for pair in samplers.tqdm(list(zip(sigmas[:-1], sigmas[1:])), desc="Denoising")]
module("ltx_pipelines_mlx")
module("ltx_pipelines_mlx.utils", samplers=samplers)
${stage2Table === null ? 'module("ltx_pipelines_mlx.scheduler")' : `module("ltx_pipelines_mlx.scheduler", STAGE_2_SIGMAS=${stage2Table})`}
two_stages = module("ltx_pipelines_mlx.ti2vid_two_stages", guided_denoise_loop=guided_denoise_loop, denoise_loop=denoise_loop)
class Pipeline:
    def __init__(self, **kwargs): pass
    def generate_and_save(self, **kwargs):
        two_stages.guided_denoise_loop(sigmas=[1.0, 0.6, 0.0][: kwargs["stage1_steps"] + 1])
        table = sys.modules["ltx_pipelines_mlx.scheduler"].__dict__.get("STAGE_2_SIGMAS", [0.9, 0.4, 0.0])
        steps = kwargs["stage2_steps"]
        two_stages.denoise_loop(sigmas=table if not steps else table[len(table) - 1 - steps:])
        return "example.mp4"
sys.argv = ["bridge", "--mode", "text", "--prompt", "a scene", "--model", "example", "--output", "example.mp4", "--steps", "2", "--cfg-scale", "3"${stage2Steps}]
args = runner.parse_args()
args.user_lora_specs = []
stderr = io.StringIO()
with patch.object(runner, "_resolve_pipeline", return_value=Pipeline), \\
     patch.object(runner, "configure_streaming_policy", return_value={"active": False}), \\
     patch.object(runner, "_pipeline_optional_kwargs", return_value={}), \\
     patch.object(runner, "_prefer_distilled_lora"), patch.object(runner, "_refuse_if_streaming_distilled_adapter_missing"), \\
     patch.object(runner, "_apply_user_loras"), patch.object(runner, "bind_output_fps"), \\
     patch.object(runner, "_two_stage_teacache_kwargs", return_value={}), \\
     patch.object(runner, "_image_conditioning_kwargs", return_value={}), \\
     patch.object(runner, "_rate_kwargs", return_value={}), \\
     patch.object(runner, "_run_with_ltx_stepwise_preview", side_effect=lambda pipe, args, run: run()), \\
     contextlib.redirect_stderr(stderr):
    assert runner.run_text(args) == "example.mp4"
assert two_stages.guided_denoise_loop is guided_denoise_loop and two_stages.denoise_loop is denoise_loop
for line in stderr.getvalue().splitlines():
    if line.startswith("SAMPLERPASS:"):
        p = json.loads(line[len("SAMPLERPASS:"):])
        print(p["label"], p["pass"], p["passes"], p["step"], p["steps"], p["overall"])
`;

  it('reports both two-stage sampler passes as one monotonic whole-render progression', () => {
    expect(runPython(twoStagePassRun()).trim().split(/\r?\n/)).toEqual([
      'First pass 1 2 0 2 0.0',
      'First pass 1 2 1 2 0.2',
      'First pass 1 2 2 2 0.4',
      'Refinement pass 2 2 0 3 0.4',
      'Refinement pass 2 2 1 3 0.6',
      'Refinement pass 2 2 2 3 0.8',
      'Refinement pass 2 2 3 3 1.0',
    ]);
  });

  it('captures a shortened refinement schedule before the first pass starts', () => {
    const lines = runPython(twoStagePassRun({ stage2Steps: ', "--stage2-steps", "1"' })).trim().split(/\r?\n/);
    expect(lines[0]).toBe('First pass 1 2 0 2 0.0');
    expect(lines.at(-1)).toBe('Refinement pass 2 2 1 1 1.0');
    expect(lines[1]).toBe(`First pass 1 2 1 2 ${1 / 3}`);
  });

  it('names each pass without a whole-render percentage when the refinement total is unknown', () => {
    expect(runPython(twoStagePassRun({ stage2Table: null })).trim().split(/\r?\n/)).toEqual([
      'First pass 1 2 0 2 None',
      'First pass 1 2 1 2 None',
      'First pass 1 2 2 2 None',
      // The pass's own sigmas reveal its schedule once it starts.
      'Refinement pass 2 2 0 2 0.5',
      'Refinement pass 2 2 1 2 0.75',
      'Refinement pass 2 2 2 2 1.0',
    ]);
  });

  // The reference-mode promise (#4874). "inspire" is only expressible where the
  // pin carries a per-image conditioning strength; everywhere else the helper has
  // to FAIL, because falling back to a bare `image=` would anchor the very frame
  // the user asked not to be anchored.
  describe('i2v reference mode', () => {
    // A fake generate_and_save whose signature decides which pin the helper sees:
    // `images=` present is the v0.14.x API, absent is a pre-rename pin.
    const condKwargs = ({ hasImagesParam, referenceMode, imageStrength }) => runPython(`${importRunner}\n${[
      'import sys, types',
      hasImagesParam
        ? 'def gen(prompt=None, images=None, image=None): pass'
        : 'def gen(prompt=None, image=None): pass',
      // Stand in for the ltx wheel: the helper only needs a constructor whose
      // instances it can hand back, and repr is what we assert against.
      'class ICI:',
      '    def __init__(self, path, frame_idx, strength):',
      '        self.path, self.frame_idx, self.strength = path, frame_idx, strength',
      '    def __repr__(self):',
      '        return f"ICI({self.path},{self.frame_idx},{self.strength})"',
      hasImagesParam
        ? 'runner._import_image_conditioning_input = lambda: ICI'
        : 'runner._import_image_conditioning_input = lambda: None',
      // The legacy monkey-patch needs the real ltx modules; report "absent" so
      // the anchored fallback path is exercised without them.
      'runner._apply_legacy_image_strength = lambda strength: False',
      'try:',
      `    print(repr(runner._image_conditioning_kwargs(gen, "/tmp/ref.png", ${imageStrength === null ? 'None' : imageStrength}, "${referenceMode}")))`,
      'except SystemExit as exc:',
      '    print("SystemExit:", str(exc))',
    ].join('\n')}`);

    it('leaves an unset anchored reference exactly as it was before the flag existed', () => {
      const out = condKwargs({ hasImagesParam: true, referenceMode: 'anchor', imageStrength: null });
      expect(out.trim()).toBe("{'image': '/tmp/ref.png'}");
    });

    it('resolves the loose default when no strength was given', () => {
      const out = condKwargs({ hasImagesParam: true, referenceMode: 'inspire', imageStrength: null });
      expect(out).toMatch(/ICI\(\/tmp\/ref\.png,0,0\.35\)/);
    });

    it('honors an explicit strength under a loose reference', () => {
      const out = condKwargs({ hasImagesParam: true, referenceMode: 'inspire', imageStrength: 0.8 });
      expect(out).toMatch(/ICI\(\/tmp\/ref\.png,0,0\.8\)/);
    });

    it('FAILS rather than anchoring when the pin has no per-image strength', () => {
      const out = condKwargs({ hasImagesParam: false, referenceMode: 'inspire', imageStrength: 0.5 });
      expect(out).toMatch(/SystemExit:/);
      expect(out).toMatch(/does not expose/i);
    });

    it('still degrades gracefully for an anchored reference on the same old pin', () => {
      const out = condKwargs({ hasImagesParam: false, referenceMode: 'anchor', imageStrength: 0.5 });
      expect(out.trim()).toContain("{'image': '/tmp/ref.png'}");
    });

    it.each(['text', 'fflf', 'extend', 'a2v', 'ic'])('rejects a loose reference in %s mode', (mode) => {
      const out = runPython(`${importRunner}\n${[
        'from types import SimpleNamespace',
        `args = SimpleNamespace(i2v_reference_mode="inspire", mode="${mode}")`,
        'try:',
        '    runner.validate_reference_mode_args(args)',
        'except SystemExit as exc:',
        '    print(str(exc))',
        'else:',
        '    raise SystemExit("a loose reference was accepted outside image mode")',
      ].join('\n')}`);
      expect(out).toMatch(/applies to --mode image only/);
    });

    it('accepts a loose reference in image mode, and anchor anywhere', () => {
      const out = runPython(`${importRunner}\n${[
        'from types import SimpleNamespace',
        'runner.validate_reference_mode_args(SimpleNamespace(i2v_reference_mode="inspire", mode="image"))',
        'runner.validate_reference_mode_args(SimpleNamespace(i2v_reference_mode="anchor", mode="a2v"))',
        'print("ok")',
      ].join('\n')}`);
      expect(out.trim()).toBe('ok');
    });

    it('defaults the flag to anchor and rejects an unknown value at the parser', () => {
      const parsed = runPython(`${importRunner}\n${[
        'import sys',
        'sys.argv = ["generate_ltx2.py", "--mode", "image", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m"]',
        'print(runner.parse_args().i2v_reference_mode)',
      ].join('\n')}`);
      expect(parsed.trim()).toBe('anchor');
    });
  });

  it('parses the optional bounded preview directory', () => {
    const output = runPython(`${importRunner}\n${[
      'import sys',
      'sys.argv = ["generate_ltx2.py", "--mode", "text", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m", "--preview-dir", "/tmp/previews"]',
      'print(runner.parse_args().preview_dir)',
    ].join('\n')}`);
    expect(output.trim()).toBe('/tmp/previews');
  });

  // The Stage-2 refine must hear the song the clip is lip-synced to, not a
  // re-noised copy of it: only while run_a2v sets the flag.
  it('holds the A2V audio latent fixed through the Stage-2 denoise loop', () => {
    const output = runPython([
      'import sys, types',
      'from dataclasses import dataclass',
      'def mod(name, **attrs):',
      '    m = types.ModuleType(name); m.__path__ = []; m.__dict__.update(attrs); sys.modules[name] = m; return m',
      '@dataclass',
      'class LatentState:',
      '    latent: object',
      '    clean_latent: object',
      '    denoise_mask: object',
      '    positions: object = None',
      '    attention_mask: object = None',
      'mod("mlx"); mod("mlx.core", zeros_like=lambda a: ["zero"] * len(a))',
      'mod("ltx_core_mlx"); mod("ltx_core_mlx.conditioning"); mod("ltx_core_mlx.conditioning.types")',
      'mod("ltx_core_mlx.conditioning.types.latent_cond", LatentState=LatentState)',
      'mod("ltx_pipelines_mlx")',
      'a2v = mod("ltx_pipelines_mlx.a2vid_two_stage", denoise_loop=lambda **kw: kw["audio_state"])',
      importRunner,
      'noised = LatentState(latent="noised", clean_latent="song", denoise_mask=[1, 1], positions="pos")',
      'print(runner._A2V_FREEZE_PATCH_OK, a2v.denoise_loop(audio_state=noised).latent)',
      'runner._A2V_FREEZE_STAGE2_AUDIO = True',
      'held = a2v.denoise_loop(audio_state=noised)',
      'print(held.latent, held.clean_latent, held.denoise_mask, held.positions)',
    ].join('\n'));
    expect(output.trim().split(/\r?\n/)).toEqual(['True noised', "song song ['zero', 'zero'] pos"]);
  });

  // Upstream dgrauet/ltx-2-mlx (#20707) builds Stage 2's audio `frozen=True`
  // and carries extra LatentState fields; the patch must neither rebuild that
  // state nor drop fields from one it does freeze.
  it('leaves an already-frozen upstream A2V audio state alone and keeps extra fields', () => {
    const output = runPython([
      'import sys, types',
      'from dataclasses import dataclass',
      'def mod(name, **attrs):',
      '    m = types.ModuleType(name); m.__path__ = []; m.__dict__.update(attrs); sys.modules[name] = m; return m',
      '@dataclass',
      'class LatentState:',
      '    latent: object',
      '    clean_latent: object',
      '    denoise_mask: object',
      '    positions: object = None',
      '    attention_mask: object = None',
      '    keyframes_mask: object = None',
      '    frozen: bool = False',
      'mod("mlx"); mod("mlx.core", zeros_like=lambda a: ["zero"] * len(a))',
      'mod("ltx_core_mlx"); mod("ltx_core_mlx.conditioning"); mod("ltx_core_mlx.conditioning.types")',
      'mod("ltx_core_mlx.conditioning.types.latent_cond", LatentState=LatentState)',
      'mod("ltx_pipelines_mlx")',
      'a2v = mod("ltx_pipelines_mlx.a2vid_two_stage", denoise_loop=lambda **kw: kw["audio_state"])',
      importRunner,
      'runner._A2V_FREEZE_STAGE2_AUDIO = True',
      'frozen = LatentState(latent="song", clean_latent="song", denoise_mask=[0], frozen=True)',
      'print(a2v.denoise_loop(audio_state=frozen) is frozen)',
      'noised = LatentState(latent="noised", clean_latent="song", denoise_mask=[1, 1], keyframes_mask="kf")',
      'held = a2v.denoise_loop(audio_state=noised)',
      'print(held.latent, held.denoise_mask, held.keyframes_mask, held.frozen)',
    ].join('\n'));
    expect(output.trim().split(/\r?\n/)).toEqual(['True', "song ['zero', 'zero'] kf False"]);
  });
});

// generate_ltx2_teacache_test.py covers the TeaCache monkey patches; nothing
// else runs it, so this wrapper is its only CI entry point.
describe.skipIf(!pyBin)('generate_ltx2_teacache_test.py unit suite', () => {
  it('passes the unittest suite', () => {
    expect(() => execFileSync(pyBin, [join(import.meta.dirname, './generate_ltx2_teacache_test.py')], {
      encoding: 'utf8', timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
});

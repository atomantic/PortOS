import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS, resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(dirname(fileURLToPath(import.meta.url)), 'generate_ltx2.py');

// Probe for an interpreter that actually RUNS rather than assuming a name — on
// Windows a bare `python` can be a Store alias STUB that exists and exits
// non-zero. Null when there is genuinely none, so the suite skips rather than
// failing. Every helper exercised here is import-free by design (stdlib only),
// so no mlx/ltx wheel is needed.
const pyBin = resolveTestPython();
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const runPython = (source) => execFileSync(pyBin, ['-c', source, script], { encoding: 'utf8' });

const importRunner = [
  'import importlib.util, sys',
  // The bridge probes MLX at import time; these stdlib fixtures must not
  // accidentally initialize an installed native wheel or its Metal device.
  'sys.modules.setdefault("mlx", None)',
  'from pathlib import Path',
  'script = Path(sys.argv[1])',
  'spec = importlib.util.spec_from_file_location("generate_ltx2", script)',
  'runner = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(runner)',
].join('\n');

// validate_text_encoder_args reads the namespace argparse produces, so every
// field it touches has to be present — a hand-built literal per test drifts the
// moment a flag is added (and fails as an AttributeError rather than an
// assertion). One builder carries the parser's own defaults; each test overrides
// only what it exercises.
const VALIDATE_ARGS_DEFAULTS = {
  gemma: null,
  text_encoder_id: null,
  text_encoder_file: [],
  text_encoder_shim_root: null,
  text_encoder_config_json: null,
};
const argsExpr = (overrides = {}) => {
  const fields = Object.entries({ ...VALIDATE_ARGS_DEFAULTS, ...overrides })
    .map(([key, value]) => `${key}=${value === null ? 'None' : JSON.stringify(value)}`);
  return `args = SimpleNamespace(${fields.join(', ')})`;
};

describe.skipIf(!pyBin)('generate_ltx2.py', () => {
  it('reports local pipeline loading as status without marking generation complete', () => {
    const source = readFileSync(script, 'utf8');
    expect(source.match(/emit_status\("Loaded"\)/g)).toHaveLength(8);
    expect(source).not.toMatch(/emit_stage\(1, 1, 1, "Loaded"\)/);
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

  // A partial flag set would silently fall back to the conditioner packed in the
  // 2.5 model and hand back a render the user has no way to tell apart from the
  // one they asked for, so the boundary rejects it instead of choosing for them.
  it.each([
    [{ text_encoder_id: 'ltx25-heretic-8bit' }, /must be given together/i],
    [{ text_encoder_file: ['/tmp/config.json'] }, /must be given together/i],
    [
      { text_encoder_id: 'ltx25-heretic-8bit', text_encoder_file: ['/tmp/config.json'] },
      /must be given together/i,
    ],
    // A traversal-shaped id would put the shim tree outside the root PortOS
    // chose — and `rmtree` it from there on the next render.
    [
      {
        text_encoder_id: '../escape',
        text_encoder_file: ['/tmp/config.json'],
        text_encoder_shim_root: '/tmp/shims',
      },
      /bare directory-safe name/i,
    ],
    // A config rewrite with nothing to rewrite: accepting it would imply the
    // stock conditioner's config gets patched, which the shim never touches.
    [{ text_encoder_config_json: '{"model_type": "gemma4"}' }, /needs --text-encoder-file/i],
    // --gemma is only read when the pack ships no local gemma4 tower, which is
    // exactly the case where the override has nothing to replace.
    [
      {
        gemma: 'mlx-community/gemma-3-12b-it-4bit',
        text_encoder_id: 'ltx25-heretic-8bit',
        text_encoder_file: ['/tmp/config.json'],
        text_encoder_shim_root: '/tmp/shims',
      },
      /--gemma cannot apply/i,
    ],
    [
      {
        text_encoder_id: 'ltx25-heretic-8bit',
        text_encoder_file: ['/tmp/config.json'],
        text_encoder_shim_root: '/tmp/shims',
        text_encoder_config_json: 'not json',
      },
      /must be valid JSON/i,
    ],
    // A bare array/string would silently contribute no keys to the merge.
    [
      {
        text_encoder_id: 'ltx25-heretic-8bit',
        text_encoder_file: ['/tmp/config.json'],
        text_encoder_shim_root: '/tmp/shims',
        text_encoder_config_json: '["model_type"]',
      },
      /must be a JSON object/i,
    ],
  ])('rejects an incoherent text-encoder argument set (%j)', (overrides, pattern) => {
    const output = runPython(`${importRunner}\n${[
      'from types import SimpleNamespace',
      argsExpr(overrides),
      'try:',
      '    runner.validate_text_encoder_args(args)',
      'except SystemExit as exc:',
      '    print(str(exc))',
      'else:',
      '    raise SystemExit("incoherent text-encoder args were accepted")',
    ].join('\n')}`);
    expect(output).toMatch(pattern);
  });

  it.each([
    ['a complete set', {
      text_encoder_id: 'ltx25-heretic-8bit',
      text_encoder_file: ['/tmp/config.json', '/tmp/model-00001-of-00003.safetensors'],
      text_encoder_shim_root: '/tmp/shims',
      text_encoder_config_json: '{"model_type": "gemma4"}',
    }],
    // The stock choice: no flags at all, and --gemma still allowed because that
    // is the untouched LTX-2.3 path through the same runner.
    ['no flags at all', {}],
    ['the 2.3 shared encoder alone', { gemma: 'mlx-community/gemma-3-12b-it-4bit' }],
  ])('accepts %s', (_label, overrides) => {
    const output = runPython(`${importRunner}\n${[
      'from types import SimpleNamespace',
      argsExpr(overrides),
      'runner.validate_text_encoder_args(args)',
      'print("ok")',
    ].join('\n')}`);
    expect(output.trim()).toBe('ok');
  });

  // The shim is a STANDALONE Gemma 4 checkpoint dir — unlike the H3 sibling it
  // links nothing through from the model pack, because mlx-lm loads a Gemma 4
  // tower from one self-describing directory.
  it('links every pinned file and generates config.json from the substitute', () => {
    const output = runPython(`${importRunner}\n${[
      'import json, tempfile',
      'with tempfile.TemporaryDirectory() as temp:',
      '    root = Path(temp)',
      '    src = root / "src"',
      '    src.mkdir()',
      '    (src / "config.json").write_text(json.dumps({',
      '        "model_type": "gemma4_unified",',
      '        "text_config": {"num_hidden_layers": 48, "hidden_size": 3840},',
      '        "quantization": {"group_size": 32, "bits": 8},',
      '        "vision_config": {"drop": True},',
      '        "audio_config": {"drop": True},',
      '    }))',
      '    for name in ("model-00001-of-00002.safetensors", "model-00002-of-00002.safetensors",',
      '                 "model.safetensors.index.json", "tokenizer.json", "tokenizer_config.json"):',
      '        (src / name).write_text(name)',
      '    files = sorted(src.iterdir())',
      '    shim = runner.build_ltx25_encoder_shim(',
      '        root / "shims", "ltx25-heretic-8bit", files, {"model_type": "gemma4"})',
      '    print(json.dumps({',
      '        "name": shim.name,',
      '        "linked": sorted(p.name for p in shim.iterdir()),',
      '        "config": json.loads((shim / "config.json").read_text()),',
      '        "config_is_link": (shim / "config.json").is_symlink(),',
      '        "shard_resolves": (shim / "tokenizer.json").read_text(),',
      '    }))',
    ].join('\n')}`);
    const result = JSON.parse(output);
    expect(result.name).toBe('ltx25-heretic-8bit');
    // Every pinned file is present, config.json among them — but generated.
    expect(result.linked).toEqual([
      'config.json',
      'model-00001-of-00002.safetensors',
      'model-00002-of-00002.safetensors',
      'model.safetensors.index.json',
      'tokenizer.json',
      'tokenizer_config.json',
    ]);
    expect(result.config_is_link).toBe(false);
    expect(result.shard_resolves).toBe('tokenizer.json');
    // The one label Gemma4LanguageModel.load() hard-rejects, corrected…
    expect(result.config.model_type).toBe('gemma4');
    // …the towers mlx-lm's sanitizer discards anyway, dropped so what remains
    // matches what the fork's own converter emits…
    expect(result.config.vision_config).toBeUndefined();
    expect(result.config.audio_config).toBeUndefined();
    // …and the packing metadata copied verbatim: a group-size mismatch
    // dequantizes to noise.
    expect(result.config.quantization).toEqual({ group_size: 32, bits: 8 });
    expect(result.config.text_config).toEqual({ num_hidden_layers: 48, hidden_size: 3840 });
  });

  // A text-only export already reports `gemma4`, so it declares no overrides —
  // the shim still regenerates config.json (to drop the towers), it just changes
  // no label.
  it('generates config.json unchanged when there are no overrides', () => {
    const output = runPython(`${importRunner}\n${[
      'import json, tempfile',
      'with tempfile.TemporaryDirectory() as temp:',
      '    root = Path(temp)',
      '    src = root / "src"',
      '    src.mkdir()',
      '    (src / "config.json").write_text(json.dumps({"model_type": "gemma4", "text_config": {"a": 1}}))',
      '    (src / "model.safetensors").write_text("w")',
      '    shim = runner.build_ltx25_encoder_shim(root / "shims", "ltx25-abliterated-4bit",',
      '                                           sorted(src.iterdir()), {})',
      '    print(json.dumps(json.loads((shim / "config.json").read_text())))',
    ].join('\n')}`);
    expect(JSON.parse(output)).toEqual({ model_type: 'gemma4', text_config: { a: 1 } });
  });

  it('drops only the unified checkpoint visual embedder before strict loading', () => {
    const output = runPython(`${importRunner}\n${[
      'import json',
      'weights = {',
      '    "model.vision_embedder.patch_dense.weight": "drop-prefixed",',
      '    "vision_embedder.pos_embedding": "drop-flat",',
      '    "model.language_model.model.embed_tokens.weight": "keep-language",',
      '    "vision_embedderish.weight": "keep-near-match",',
      '}',
      'print(json.dumps(runner.filter_ltx25_unified_weights(weights), sort_keys=True))',
    ].join('\n')}`);
    expect(JSON.parse(output)).toEqual({
      'model.language_model.model.embed_tokens.weight': 'keep-language',
      'vision_embedderish.weight': 'keep-near-match',
    });
  });

  // Rebuilt from scratch every render: a stale shim pointing at a blob the user
  // has since re-downloaded would otherwise load silently-wrong weights.
  it('replaces a stale shim rather than merging into it', () => {
    const output = runPython(`${importRunner}\n${[
      'import json, tempfile',
      'with tempfile.TemporaryDirectory() as temp:',
      '    root = Path(temp)',
      '    src = root / "src"',
      '    src.mkdir()',
      '    (src / "config.json").write_text(json.dumps({"model_type": "gemma4"}))',
      '    (src / "model.safetensors").write_text("fresh")',
      '    stale = root / "shims" / "ltx25-abliterated-4bit"',
      '    stale.mkdir(parents=True)',
      '    (stale / "model-00009-of-00009.safetensors").write_text("stale")',
      '    shim = runner.build_ltx25_encoder_shim(root / "shims", "ltx25-abliterated-4bit",',
      '                                           sorted(src.iterdir()), {})',
      '    print(json.dumps(sorted(p.name for p in shim.iterdir())))',
    ].join('\n')}`);
    expect(JSON.parse(output)).toEqual(['config.json', 'model.safetensors']);
  });

  it.each([
    [
      'a file that is not on disk',
      ['    files = [src / "config.json", root / "absent.safetensors"]'],
      /Substituted text encoder is missing/,
    ],
    // Every file is linked by basename, so two same-named files from different
    // subdirectories would collide on one symlink name.
    [
      'two files with the same basename',
      [
        '    (src / "nested").mkdir()',
        '    (src / "nested" / "config.json").write_text("{}")',
        '    files = [src / "config.json", src / "nested" / "config.json"]',
      ],
      /duplicate file names/,
    ],
    // The generated config.json is derived from the substitute's own, so an
    // entry that never pinned it has nothing to derive from.
    [
      'a file set with no config.json',
      ['    files = [src / "model.safetensors"]'],
      /must pin its own config\.json/,
    ],
  ])('refuses to build a shim from %s', (_label, setup, pattern) => {
    const output = runPython(`${importRunner}\n${[
      'import json, tempfile',
      'with tempfile.TemporaryDirectory() as temp:',
      '    root = Path(temp)',
      '    src = root / "src"',
      '    src.mkdir()',
      '    (src / "config.json").write_text(json.dumps({"model_type": "gemma4"}))',
      '    (src / "model.safetensors").write_text("w")',
      ...setup,
      '    try:',
      '        runner.build_ltx25_encoder_shim(root / "shims", "e", files, {})',
      '    except RuntimeError as exc:',
      '        print(str(exc))',
      '    else:',
      '        raise SystemExit("an unbuildable shim was accepted")',
    ].join('\n')}`);
    expect(output).toMatch(pattern);
  });

  // Patched on the CLASS, not on a constructed pipeline, so no mode — present or
  // added later — can build a pipeline that skips the substitution.
  const stubPromptEncoder = (encoderClassName) => [
    'import sys, types',
    'pkg = types.ModuleType("ltx_pipelines_mlx")',
    'utils = types.ModuleType("ltx_pipelines_mlx.utils")',
    'blocks = types.ModuleType("ltx_pipelines_mlx.utils.blocks")',
    `class ${encoderClassName}: pass`,
    'class PromptEncoder:',
    '    def _text_encoder_source(self):',
    `        return "/packed/text_encoder", ${encoderClassName}`,
    'blocks.PromptEncoder = PromptEncoder',
    'sys.modules["ltx_pipelines_mlx"] = pkg',
    'sys.modules["ltx_pipelines_mlx.utils"] = utils',
    'sys.modules["ltx_pipelines_mlx.utils.blocks"] = blocks',
  ];

  it('redirects the packed conditioner resolution at the shim for every instance', () => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoder('Gemma4LanguageModel'),
      'runner.install_ltx25_encoder_override(Path("/shims/ltx25-heretic-8bit"))',
      // A pipeline constructed AFTER the patch and one whose class was captured
      // before it both resolve to the shim — that is the point of patching the
      // class rather than an instance.
      'path, cls = PromptEncoder()._text_encoder_source()',
      'print(path)',
      // The encoder CLASS still comes from the pinned fork's own resolution, so
      // nothing here imports it from a path the fork could move.
      'print(cls.__name__)',
    ].join('\n')}`);
    // Split on \r?\n: Python's print writes CRLF on Windows, and a trailing \r
    // on the first line would fail an equality that passes everywhere else.
    expect(output.trim().split(/\r?\n/)).toEqual([
      join('/shims', 'ltx25-heretic-8bit'),
      'Gemma4LanguageModel',
    ]);
  });

  // Reaching this flag on an LTX-2.3 model dir would condition on a Gemma 3
  // tower loaded from a Gemma 4 shim — fail loudly instead.
  it('refuses to substitute into a pack whose own conditioner is not gemma4', () => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoder('GemmaLanguageModel'),
      'runner.install_ltx25_encoder_override(Path("/shims/e"))',
      'try:',
      '    PromptEncoder()._text_encoder_source()',
      'except RuntimeError as exc:',
      '    print(str(exc))',
      'else:',
      '    raise SystemExit("a non-gemma4 pack was substituted into")',
    ].join('\n')}`);
    expect(output).toMatch(/needs an LTX-2\.5 pack whose own conditioner is gemma4/);
    expect(output).toMatch(/GemmaLanguageModel/);
  });

  // ── Gemma prompt-encode budget + boundary markers (#4589) ──────────────────
  // The markers are what lets PortOS tell "the Metal watchdog killed the prompt
  // encoder" (worth one relaunch with smaller command buffers) from "it killed the
  // denoise loop" (not worth anything), so their exact text and their emission
  // on BOTH the success and the failure path are load-bearing.
  const stubPromptEncoderModule = (body) => [
    'import sys, types',
    'pkg = types.ModuleType("ltx_pipelines_mlx")',
    'utils = types.ModuleType("ltx_pipelines_mlx.utils")',
    'blocks = types.ModuleType("ltx_pipelines_mlx.utils.blocks")',
    'class PromptEncoder:',
    ...body,
    'blocks.PromptEncoder = PromptEncoder',
    'sys.modules["ltx_pipelines_mlx"] = pkg',
    'sys.modules["ltx_pipelines_mlx.utils"] = utils',
    'sys.modules["ltx_pipelines_mlx.utils.blocks"] = blocks',
  ];

  it('brackets a successful prompt encode with the two markers, once per install', () => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoderModule([
        '    def encode(self, prompt):',
        '        print("ENCODED:" + prompt)',
        '        return ("video", "audio")',
      ]),
      'import contextlib',
      // Installed twice on purpose: main() runs once, but an idempotent patch is
      // what keeps a future second install from nesting the brackets and
      // emitting the begin marker twice for one encode.
      'runner.install_prompt_encode_markers()',
      'runner.install_prompt_encode_markers()',
      'with contextlib.redirect_stderr(sys.stdout):',
      '    result = PromptEncoder().encode("a cat")',
      'print(result)',
    ].join('\n')}`);
    const lines = output.trim().split(/\r?\n/);
    expect(lines).toEqual([
      'STAGE:encode-prompt',
      'ENCODED:a cat',
      'STAGE:encode-prompt-done',
      "('video', 'audio')",
    ]);
  });

  // The end marker means "control left the encoder", not "the encode succeeded".
  // Emitting it from `finally` biases PortOS AWAY from relaunching, which is the
  // safe direction — a hard Metal abort kills the process outright, so `finally`
  // never runs and the phase correctly stays open.
  it('still emits the end marker when the encode raises', () => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoderModule([
        '    def encode(self, prompt):',
        '        raise RuntimeError("gemma exploded")',
      ]),
      'import contextlib',
      'runner.install_prompt_encode_markers()',
      'with contextlib.redirect_stderr(sys.stdout):',
      '    try:',
      '        PromptEncoder().encode("a cat")',
      '    except RuntimeError as exc:',
      '        print("RAISED:" + str(exc))',
    ].join('\n')}`);
    expect(output.trim().split(/\r?\n/)).toEqual([
      'STAGE:encode-prompt',
      'STAGE:encode-prompt-done',
      'RAISED:gemma exploded',
    ]);
  });

  // A pin without PromptEncoder must not crash the render — PortOS simply never
  // sees an encode phase there, and so never arms the retry.
  it('is a no-op when the pin exposes no PromptEncoder', () => {
    const output = runPython(`${importRunner}\n${[
      'import sys',
      'sys.modules.pop("ltx_pipelines_mlx.utils.blocks", None)',
      'runner.install_prompt_encode_markers()',
      'print("ok")',
    ].join('\n')}`);
    expect(output.trim()).toBe('ok');
  });

  // The upstream tokenizer keeps only the LAST max_length tokens, so an over-long
  // prompt silently loses its beginning. The stub reproduces that truncation so
  // the assertion is on the token sequence the encoder actually receives, not on
  // the unchanged Python string.
  const truncatingEncoder = [
    '    _text_encoder = type("E", (), {"_tokenizer": type("T", (), {"encode": lambda self, t: t.split()})()})()',
    '    def load(self): pass',
    '    def encode(self, prompt):',
    '        import os',
    '        limit = int(os.environ.get("LTX2_GEMMA_MAX_LENGTH", "1024"))',
    '        tokens = prompt.strip().split()',
    '        if len(tokens) > limit: tokens = tokens[-limit:]',
    '        return (tokens[0], tokens[-1])',
  ];

  it.each([['at the 1024 limit', 1024], ['inside 513-1024', 800]])('hands the encoder the whole prompt %s (first and last token intact)', (_label, count) => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoderModule(truncatingEncoder),
      'import contextlib, os',
      'os.environ.pop("LTX2_GEMMA_MAX_LENGTH", None)',
      'runner.install_prompt_encode_markers()',
      `prompt = " ".join("t%d" % i for i in range(${count}))`,
      'with contextlib.redirect_stderr(sys.stdout):',
      '    print(PromptEncoder().encode(prompt))',
    ].join('\n')}`);
    expect(output.trim().split(/\r?\n/).pop()).toBe(`('t0', 't${count - 1}')`);
  });

  it('refuses an over-limit prompt with the measured count and limit before encoding', () => {
    const output = runPython(`${importRunner}\n${[
      ...stubPromptEncoderModule(truncatingEncoder.map((l) => (l.includes('return (tokens[0]') ? '        raise RuntimeError("encoder reached")' : l))),
      'import contextlib, os',
      'os.environ.pop("LTX2_GEMMA_MAX_LENGTH", None)',
      'runner.install_prompt_encode_markers()',
      'prompt = " ".join("t%d" % i for i in range(1025))',
      'with contextlib.redirect_stderr(sys.stdout):',
      '    try:',
      '        PromptEncoder().encode(prompt)',
      '    except SystemExit as exc:',
      '        print("REFUSED:" + str(exc))',
    ].join('\n')}`);
    expect(output).toMatch(/REFUSED:Prompt is 1025 Gemma tokens but the text encoder accepts at most 1024/);
    expect(output).not.toMatch(/encoder reached/);
  });

  it('no longer exposes a flag that lowers the encoder sequence budget', () => {
    const output = runPython(`${importRunner}\n${[
      'import sys',
      'sys.argv = ["generate_ltx2.py", "--mode", "text", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m", "--gemma-max-length", "512"]',
      'try:',
      '    runner.parse_args()',
      'except SystemExit:',
      '    print("REJECTED")',
    ].join('\n')}`);
    expect(output).toMatch(/REJECTED/);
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

// Speed profiles (#4875). The Node side decides the schedule declaratively;
// this process owns the two questions only it can answer — is the pinned
// pipeline new enough for `enable_teacache`, and is the required distilled
// adapter in the pack — and reports both back on one SPEEDPROFILE: line. All
// stdlib-only, so no mlx/ltx wheel is needed here.
describe.skipIf(!pyBin)('generate_ltx2.py speed-profile reporting', () => {
  const PROFILE_ARGS = [
    'import argparse',
    'def ns(**kw):',
    "    d = dict(speed_profile='fast', steps=8, stage2_steps=3, cfg_scale=1.0,",
    "             teacache=True, teacache_thresh=None, require_adapter='needed.safetensors', mode='text')",
    '    d.update(kw)',
    '    return argparse.Namespace(**d)',
    // Capture the STATUS:/SPEEDPROFILE: lines the helper writes to stderr.
    'import contextlib, io',
    'ERR = io.StringIO()',
  ].join('\n');

  const runProfile = (body) => runPython(`${importRunner}\n${PROFILE_ARGS}\n${body}`);

  // Python's print() ends lines with \r\n on Windows, so a plain split('\n')
  // leaves a trailing \r that trim()-ing the whole output cannot reach.
  const outLines = (out) => out.trim().split(/\r?\n/).map((l) => l.trimEnd());

  // A pin that HAS the kwarg (the shipped one) vs a pre-rename pin that does
  // not. The second case is the one that matters: passing the kwarg there is a
  // TypeError mid-render, not a slow render.
  const PIN_DEFS = [
    'def modern(self, prompt, output_path, *, frame_rate, stage1_steps=None, enable_teacache=False, teacache_thresh=None): ...',
    'def legacy(self, prompt, output_path, *, frame_rate, stage1_steps=None): ...',
    'def kwargs_pin(self, prompt, output_path, **kw): ...',
  ].join('\n');

  it('passes the TeaCache kwargs through on a pin that accepts them', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(modern, ns())',
      "print(sorted(kw.items()))",
      "print(runner._SPEED_PROFILE_REPORT['teacache'], runner._SPEED_PROFILE_REPORT['degraded'])",
    ].join('\n'));
    // No threshold override declared, so the kwarg is omitted entirely and
    // the pin applies its own calibrated default (0.5) — passing None would
    // just re-state the default through an argument some pins don't have.
    expect(out).toContain("[('enable_teacache', True)]");
    expect(out).toContain('True []');
  });

  // A bare **kwargs wrapper ACCEPTS the argument without erroring, but nothing
  // says it forwards it — so claiming the speed-up would be exactly the
  // misleading claim this whole path exists to prevent. Degrade instead.
  it('degrades on a bare **kwargs pin rather than claiming an unverifiable speed-up', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(kwargs_pin, ns())',
      "print(kw, runner._SPEED_PROFILE_REPORT['teacache'], runner._SPEED_PROFILE_REPORT['degraded'])",
    ].join('\n'));
    expect(out.trim()).toBe("{} False ['teacache']");
  });

  // A pin carrying enable_teacache but NOT teacache_thresh must not be handed
  // the second kwarg — that is a TypeError mid-render, i.e. a lever we could
  // not apply turned into a failed render.
  // A positional-only parameter (or a `**name` catch-all spelled the same)
  // matches by NAME but cannot be passed by keyword — accepting it would raise
  // TypeError at the call, the very outcome the probe exists to avoid.
  it('rejects a same-named parameter that cannot actually be passed by keyword', () => {
    const out = runProfile([
      // positional-only (PEP 570) and a catch-all that happens to share the name
      'def positional_only(self, enable_teacache=False, /, *, frame_rate=24): ...',
      'def catch_all(self, *, frame_rate=24, **enable_teacache): ...',
      'def keyword_ok(self, *, frame_rate=24, enable_teacache=False): ...',
      "print(runner._accepts_kwarg(positional_only, 'enable_teacache'))",
      "print(runner._accepts_kwarg(catch_all, 'enable_teacache'))",
      "print(runner._accepts_kwarg(keyword_ok, 'enable_teacache'))",
    ].join('\n'));
    expect(outLines(out)).toEqual(['False', 'False', 'True']);
  });

  it('probes teacache_thresh separately from enable_teacache', () => {
    const out = runProfile([
      'def enable_only(self, prompt, output_path, *, frame_rate, stage1_steps=None, enable_teacache=False): ...',
      'runner.speed_profile_begin(ns(teacache_thresh=0.8))',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(enable_only, ns(teacache_thresh=0.8))',
      'print(sorted(kw.items()))',
      // TeaCache itself applied, but the profile asked to sample at 0.8 and the
      // render did not — a partly-applied profile, so it is recorded as such
      // rather than reported as a clean full run.
      "print(runner._SPEED_PROFILE_REPORT['teacache'], runner._SPEED_PROFILE_REPORT['degraded'])",
      "print(runner._SPEED_PROFILE_REPORT['teacacheThresh'])",
    ].join('\n'));
    const [kw, state, thresh] = outLines(out);
    expect(kw).toBe("[('enable_teacache', True)]");
    expect(state).toBe("True ['teacacheThresh']");
    expect(thresh).toBe('None');
  });

  // The mirror case: NO override declared means nothing was lost — the pin's
  // own calibrated default is exactly what the profile wanted, so this must
  // NOT be reported as degraded.
  it('does not degrade when the profile declared no threshold to lose', () => {
    const out = runProfile([
      'def enable_only(self, prompt, output_path, *, frame_rate, stage1_steps=None, enable_teacache=False): ...',
      'runner.speed_profile_begin(ns(teacache_thresh=None))',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(enable_only, ns(teacache_thresh=None))',
      "print(sorted(kw.items()), runner._SPEED_PROFILE_REPORT['degraded'])",
    ].join('\n'));
    expect(out.trim()).toBe("[('enable_teacache', True)] []");
  });

  it('omits teacache_thresh entirely when the profile declares no override', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(modern, ns())',
      "print(sorted(kw.items()))",
    ].join('\n'));
    expect(out.trim()).toBe("[('enable_teacache', True)]");
  });

  // The core honesty rule: an unavailable lever degrades LOUDLY. The render
  // still happens at the profile's step schedule; it just isn't presented as
  // the full speed-up.
  it('degrades with an explicit status when the pin predates the kwarg', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(legacy, ns())',
      'print(kw)',
      "print(runner._SPEED_PROFILE_REPORT['degraded'])",
      "print([l for l in ERR.getvalue().splitlines() if l.startswith('STATUS:')])",
    ].join('\n'));
    expect(out).toContain('{}');
    expect(out).toContain("['teacache']");
    expect(out).toMatch(/STATUS:TeaCache unavailable/);
  });

  it('passes an explicit threshold override through', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns(teacache_thresh=0.8))',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(modern, ns(teacache_thresh=0.8))',
      "print(kw['teacache_thresh'])",
    ].join('\n'));
    expect(out.trim()).toBe('0.8');
  });

  // DEFAULT PRESERVATION: without --speed-profile the whole mechanism is inert.
  it('is completely silent and emits nothing without a profile', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns(speed_profile=None))',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(modern, ns(speed_profile=None, teacache=False))',
      "    runner.speed_profile_degrade('teacache', 'should not appear')",
      '    runner.speed_profile_emit()',
      'print(kw, runner._SPEED_PROFILE_REPORT, repr(ERR.getvalue()))',
    ].join('\n'));
    expect(out.trim()).toBe("{} {} ''");
  });

  it('never enables TeaCache when the profile did not ask for it', () => {
    const out = runProfile([
      PIN_DEFS,
      'runner.speed_profile_begin(ns(teacache=False))',
      'with contextlib.redirect_stderr(ERR):',
      '    kw = runner._two_stage_teacache_kwargs(modern, ns(teacache=False))',
      "print(kw, runner._SPEED_PROFILE_REPORT['degraded'])",
    ].join('\n'));
    expect(out.trim()).toBe('{} []');
  });

  it('emits a single parseable SPEEDPROFILE: line naming what applied', () => {
    const out = runProfile([
      PIN_DEFS,
      'import json',
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      '    runner._two_stage_teacache_kwargs(modern, ns())',
      "    runner.speed_profile_applied(adapter='needed.safetensors')",
      '    runner.speed_profile_emit()',
      "lines = [l for l in ERR.getvalue().splitlines() if l.startswith('SPEEDPROFILE:')]",
      'print(len(lines))',
      "print(json.dumps(json.loads(lines[0][len('SPEEDPROFILE:'):]), sort_keys=True))",
    ].join('\n'));
    const [count, payload] = outLines(out);
    expect(count).toBe('1');
    expect(JSON.parse(payload)).toEqual({
      id: 'fast',
      steps: 8,
      stage2Steps: 3,
      cfgScale: 1.0,
      teacache: true,
      teacacheThresh: null,
      adapter: 'needed.safetensors',
      degraded: [],
    });
  });

  it('does not repeat a lever already recorded as degraded', () => {
    const out = runProfile([
      'runner.speed_profile_begin(ns())',
      'with contextlib.redirect_stderr(ERR):',
      "    runner.speed_profile_degrade('teacache', 'first')",
      "    runner.speed_profile_degrade('teacache', 'second')",
      "print(runner._SPEED_PROFILE_REPORT['degraded'])",
    ].join('\n'));
    expect(out.trim()).toBe("['teacache']");
  });

  it.each([
    ['omitted', [], ['None', 'False', 'None']],
    ['given', ['--speed-profile', 'fast', '--teacache', '--require-adapter', 'a.safetensors'], ['fast', 'True', 'a.safetensors']],
  ])('parses the speed-profile flags when %s', (_label, extra, expected) => {
    const out = runPython(`${importRunner}\n${[
      'import sys',
      `sys.argv = ["generate_ltx2.py", "--mode", "text", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m"] + ${JSON.stringify(extra)}`,
      'a = runner.parse_args()',
      'print(a.speed_profile)',
      'print(a.teacache)',
      'print(a.require_adapter)',
    ].join('\n')}`);
    expect(outLines(out)).toEqual(expected);
  });
});

// The allocator-cache ceiling is what keeps MLX's freed-buffer cache from
// competing with a long render's live tensors. Every case here runs against the
// module's own helpers rather than a real MLX: the policy has to be right on a
// machine size the test host does not have, and the "installed MLX has no such
// API" branch cannot be produced by an install that does.
describe.skipIf(!pyBin)('generate_ltx2.py MLX allocator-cache policy', () => {
  const GB = 1024 * 1024 * 1024;
  const runJson = (body) => JSON.parse(runPython(`${importRunner}\n${body.join('\n')}`));

  // A fake mlx.core planted in sys.modules, so the probe sees exactly the API
  // surface each case is about — and never the host's real wheel.
  const fakeMlx = (attrs) => [
    'import sys, types',
    'CALLS = []',
    'core = types.ModuleType("mlx.core")',
    ...attrs,
    'pkg = types.ModuleType("mlx")',
    'pkg.core = core',
    'sys.modules["mlx"] = pkg',
    'sys.modules["mlx.core"] = core',
  ];
  const MODERN_MLX = fakeMlx(['core.set_cache_limit = lambda n: CALLS.append(("modern", n))']);
  const LEGACY_MLX = fakeMlx([
    'core.metal = types.SimpleNamespace(set_cache_limit=lambda n: CALLS.append(("legacy", n)))',
  ]);
  const NO_CACHE_API = fakeMlx(['core.metal = types.SimpleNamespace()']);
  // A venv with no MLX at all reaches the same branch through the import.
  const NO_MLX = ['import sys', 'sys.modules["mlx"] = None', 'sys.modules.pop("mlx.core", None)'];

  it.each([
    // Under the floor a proportional cap would leave the allocator thrashing,
    // so a small machine still gets the 1 GB floor rather than 512 MB.
    ['a machine below the floor', 4 * GB, 1024],
    ['a 16 GB machine', 16 * GB, 2048],
    ['a 64 GB machine', 64 * GB, 8192],
    // 1/8 hits the ceiling exactly at 96 GB; past it the cap holds, so a very
    // large box does not park tens of GB in the cache "just in case".
    ['the machine where the ceiling starts biting', 96 * GB, 12288],
    ['a 512 GB machine', 512 * GB, 12288],
  ])('derives a bounded ceiling for %s', (_label, bytes, expected) => {
    const result = runJson([
      'import json',
      `print(json.dumps(runner.derive_mlx_cache_limit_mb(${bytes})))`,
    ]);
    expect(result).toBe(expected);
  });

  // An unreadable machine gets NO policy rather than the floor: a blind 1 GB
  // cap would throttle a large box exactly as readily as it protects a small
  // one, and MLX's own default is the known-safe behavior.
  it.each([['unknown', 'None'], ['zero', '0'], ['negative', '-1'], ['non-numeric', '"lots"']])(
    'derives no ceiling from %s physical memory',
    (_label, expr) => {
      const result = runJson(['import json', `print(json.dumps(runner.derive_mlx_cache_limit_mb(${expr})))`]);
      expect(result).toBeNull();
    },
  );

  it('prefers an explicit flag over the environment, and both over the derived ceiling', () => {
    const result = runJson([
      'import json',
      'physical = 64 * 1024 ** 3',
      'print(json.dumps({',
      '    "flag": runner.resolve_mlx_cache_policy(physical, "2048", "3072"),',
      '    "env": runner.resolve_mlx_cache_policy(physical, None, "3072"),',
      '    "derived": runner.resolve_mlx_cache_policy(physical, None, None),',
      '    "unknown": runner.resolve_mlx_cache_policy(None, None, None),',
      '}))',
    ]);
    // An override REPLACES the derived ceiling — 2048 is below what a 64 GB box
    // would derive, and it still wins.
    expect(result.flag).toEqual({ limitMb: 2048, source: 'flag' });
    expect(result.env).toEqual({ limitMb: 3072, source: 'env' });
    expect(result.derived).toEqual({ limitMb: 8192, source: 'derived' });
    expect(result.unknown).toEqual({ limitMb: null, source: 'unknown-memory' });
  });

  // Silently ignoring a bad override would report a ceiling the caller never
  // asked for, which is worse than refusing the run.
  it.each([
    ['a word', '"lots"', /--mlx-cache-limit-mb must be a positive whole number/],
    ['zero', '"0"', /--mlx-cache-limit-mb must be a positive whole number/],
    ['a negative count', '"-512"', /--mlx-cache-limit-mb must be a positive whole number/],
    ['a fraction', '"2048.5"', /--mlx-cache-limit-mb must be a positive whole number/],
  ])('rejects %s as an override', (_label, expr, pattern) => {
    const output = runPython(`${importRunner}\n${[
      'try:',
      `    runner.resolve_mlx_cache_policy(64 * 1024 ** 3, ${expr}, None)`,
      'except SystemExit as exc:',
      '    print(str(exc))',
      'else:',
      '    raise SystemExit("a bad cache-limit override was accepted")',
    ].join('\n')}`);
    expect(output).toMatch(pattern);
  });

  it('rejects a bad ambient override by its environment-variable name', () => {
    const output = runPython(`${importRunner}\n${[
      'try:',
      '    runner.resolve_mlx_cache_policy(64 * 1024 ** 3, None, "not-a-number")',
      'except SystemExit as exc:',
      '    print(str(exc))',
      'else:',
      '    raise SystemExit("a bad ambient cache limit was accepted")',
    ].join('\n')}`);
    expect(output).toMatch(/PORTOS_MLX_CACHE_LIMIT_MB must be a positive whole number/);
  });

  it.each([
    ['the modern spelling', MODERN_MLX, 'modern'],
    // A pin predating the move still has to be capped, so the legacy spelling
    // is probed rather than assumed gone.
    ['the legacy mx.metal spelling', LEGACY_MLX, 'legacy'],
  ])('applies the limit through %s', (_label, mlx, expectedSpelling) => {
    const result = runJson([
      ...mlx,
      'import json',
      'applied = runner.apply_mlx_cache_policy({"limitMb": 2048, "source": "flag"})',
      'print(json.dumps({"applied": applied, "calls": CALLS}))',
    ]);
    expect(result.applied).toBe(true);
    // MB in the policy, BYTES at the MLX boundary.
    expect(result.calls).toEqual([[expectedSpelling, 2048 * 1024 * 1024]]);
  });

  it.each([
    ['exposes no cache-limit API', NO_CACHE_API],
    ['is not installed at all', NO_MLX],
  ])('degrades with a status line when the MLX %s', (_label, mlx) => {
    const result = runJson([
      ...mlx,
      'import contextlib, io, json',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    applied = runner.apply_mlx_cache_policy({"limitMb": 2048, "source": "flag"}, announce=True)',
      'print(json.dumps({"applied": applied, "stderr": err.getvalue()}))',
    ]);
    expect(result.applied).toBe(false);
    expect(result.stderr).toMatch(/^STATUS:Installed MLX exposes no cache-limit API/);
  });

  it('reports the effective policy on the existing STATUS channel', () => {
    const result = runJson([
      ...MODERN_MLX,
      'import contextlib, io, json',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    runner.apply_mlx_cache_policy({"limitMb": 8192, "source": "derived"}, announce=True)',
      '    runner.apply_mlx_cache_policy({"limitMb": None, "source": "unknown-memory"}, announce=True)',
      'print(json.dumps({"stderr": err.getvalue()}))',
    ]);
    expect(result.stderr.split(/\r?\n/).filter(Boolean)).toEqual([
      'STATUS:MLX allocator cache capped at 8192 MB (derived)',
      'STATUS:MLX allocator cache left at its default — physical memory unknown',
    ]);
  });

  // Loading weights resets the allocator limit, and a two-stage or chained job
  // renders more than once inside one process — so the cap has to be reasserted
  // per render, not just at startup.
  it('reasserts the ceiling before every render', () => {
    const result = runJson([
      ...MODERN_MLX,
      'import json',
      'from types import SimpleNamespace',
      'runner._MLX_CACHE_POLICY = {"limitMb": 4096, "source": "flag"}',
      'runner._install_ltx_stepwise_preview = lambda pipe, args: (lambda: None)',
      'rendered = []',
      'for _ in range(3):',
      '    runner._run_with_ltx_stepwise_preview(object(), SimpleNamespace(), lambda: rendered.append(1))',
      'print(json.dumps({"renders": len(rendered), "calls": CALLS}))',
    ]);
    expect(result.renders).toBe(3);
    expect(result.calls).toEqual(Array.from({ length: 3 }, () => ['modern', 4096 * 1024 * 1024]));
  });

  // The reassertion must never be what fails a render: an MLX that raises from
  // the setter still lets the render proceed uncapped.
  it('lets the render proceed when the MLX setter raises', () => {
    const result = runJson([
      ...fakeMlx(['def boom(_n): raise RuntimeError("metal is busy")', 'core.set_cache_limit = boom']),
      'import contextlib, io, json',
      'err = io.StringIO()',
      'with contextlib.redirect_stderr(err):',
      '    applied = runner.apply_mlx_cache_policy({"limitMb": 2048, "source": "flag"}, announce=True)',
      'print(json.dumps({"applied": applied, "stderr": err.getvalue()}))',
    ]);
    expect(result.applied).toBe(false);
    expect(result.stderr).toMatch(/metal is busy/);
  });

  // The startup call and the per-render reassertion have to read the SAME
  // policy, so the one main() installs is the one the render path picks up.
  it('installs the run policy the render path then reasserts', () => {
    const result = runJson([
      ...MODERN_MLX,
      'import contextlib, io, json',
      'from types import SimpleNamespace',
      'with contextlib.redirect_stderr(io.StringIO()):',
      '    policy = runner.configure_mlx_cache(SimpleNamespace(mlx_cache_limit_mb="2048"))',
      'runner._install_ltx_stepwise_preview = lambda pipe, args: (lambda: None)',
      'runner._run_with_ltx_stepwise_preview(object(), SimpleNamespace(), lambda: None)',
      'print(json.dumps({"policy": policy, "stored": runner._MLX_CACHE_POLICY, "calls": CALLS}))',
    ]);
    expect(result.policy).toEqual({ limitMb: 2048, source: 'flag' });
    expect(result.stored).toEqual(result.policy);
    // Once at startup, once more for the render.
    expect(result.calls).toEqual([
      ['modern', 2048 * 1024 * 1024],
      ['modern', 2048 * 1024 * 1024],
    ]);
  });

  it('parses the override flag and defaults it to absent', () => {
    const out = runPython(`${importRunner}\n${[
      'import sys',
      'base = ["generate_ltx2.py", "--mode", "text", "--prompt", "p", "--output", "/tmp/o.mp4", "--model", "m"]',
      'sys.argv = base',
      'print(runner.parse_args().mlx_cache_limit_mb)',
      'sys.argv = base + ["--mlx-cache-limit-mb", "2048"]',
      'print(runner.parse_args().mlx_cache_limit_mb)',
    ].join('\n')}`);
    expect(out.trim().split(/\r?\n/).map((l) => l.trimEnd())).toEqual(['None', '2048']);
  });

  // ── Frame-one anchor across an ancestral (SDE) denoise (#5422) ─────────────
  // LTX-2.5 samples distilled stage 1 with the ancestral Euler loop, which
  // renoises the whole latent every step. A pin that does not re-apply the
  // conditioning mask AFTER that renoise leaves the anchor clean only on the
  // terminal step, so the clip is plausible but unrelated to the supplied
  // image. These cases run a REAL miniature ancestral loop — a pure-Python
  // stand-in for the pinned sampler, imported from a temp package rather than
  // planted in sys.modules, because the native-preservation probe reads the
  // loop's source and source only exists for a module loaded from a file.
  describe('i2v anchor invariant', () => {
    // 4 video tokens, token 0 conditioned on the supplied image (mask 0 =
    // preserve) and held at 7.0; 3 audio tokens, fully generated (uniform
    // mask) — the T2V-shaped control that must come out byte-identical.
    const LATENT_COND_PY = [
      'class Vec(list):',
      '    """A latent with a shape, so the hook can key conditioning by it."""',
      '    @property',
      '    def shape(self):',
      '        return (len(self),)',
      '',
      '',
      'class LatentState:',
      '    def __init__(self, latent, clean_latent, denoise_mask):',
      '        self.latent = latent',
      '        self.clean_latent = clean_latent',
      '        self.denoise_mask = denoise_mask',
      '',
      '',
      'def apply_denoise_mask(x0, clean_latent, denoise_mask):',
      '    return Vec(v * m + c * (1.0 - m) for v, c, m in zip(x0, clean_latent, denoise_mask))',
      '',
    ].join('\n');

    const samplersPy = ({ ancestral = true, nativeReapply = false, inlineBlend = false } = {}) => {
      const lines = [
        'from ltx_core_mlx.conditioning.types.latent_cond import LatentState, Vec, apply_denoise_mask',
        '',
        '',
        'def euler_step(sample, denoised, sigma, sigma_next):',
        '    ratio = sigma_next / sigma',
        '    return Vec(ratio * s + (1.0 - ratio) * d for s, d in zip(sample, denoised))',
        '',
      ];
      if (!ancestral) return lines.join('\n');
      return lines.concat([
        '',
        'def ancestral_euler_step(sample, denoised, sigma, sigma_next, noise=None, eta=1.0):',
        '    if sigma_next == 0:',
        '        return Vec(denoised)',
        '    ratio = sigma_next / sigma',
        '    stepped = [ratio * s + (1.0 - ratio) * d for s, d in zip(sample, denoised)]',
        '    if eta > 0 and noise is not None:',
        '        stepped = [v + eta * sigma_next * n for v, n in zip(stepped, noise)]',
        '    return Vec(stepped)',
        '',
        '',
        ...(inlineBlend ? [
          'def _blend(x0, state):',
          '    return Vec(v * m + c * (1.0 - m) for v, c, m in',
          '               zip(x0, state.clean_latent, state.denoise_mask))',
          '',
          '',
        ] : []),
        'def ancestral_denoise_loop(model, video_state, audio_state, sigmas, observer=None):',
        '    video_x, audio_x = video_state.latent, audio_state.latent',
        '    for step, (sigma, sigma_next) in enumerate(zip(sigmas[:-1], sigmas[1:])):',
        '        video_x0, audio_x0 = model(video_x, audio_x, sigma)',
        ...(inlineBlend ? [
          '        video_x0 = _blend(video_x0, video_state)',
          '        audio_x0 = _blend(audio_x0, audio_state)',
        ] : [
          '        video_x0 = apply_denoise_mask(video_x0, video_state.clean_latent, video_state.denoise_mask)',
          '        audio_x0 = apply_denoise_mask(audio_x0, audio_state.clean_latent, audio_state.denoise_mask)',
        ]),
        '        if sigma_next == 0:',
        '            video_x, audio_x = video_x0, audio_x0',
        '            break',
        '        noise_v = Vec((step + 1) * 0.5 for _ in video_x)',
        '        noise_a = Vec((step + 1) * 0.25 for _ in audio_x)',
        '        video_x = ancestral_euler_step(video_x, video_x0, sigma, sigma_next, noise_v)',
        '        audio_x = ancestral_euler_step(audio_x, audio_x0, sigma, sigma_next, noise_a)',
        ...(nativeReapply ? [
          '        video_x = apply_denoise_mask(video_x, video_state.clean_latent, video_state.denoise_mask)',
          '        audio_x = apply_denoise_mask(audio_x, audio_state.clean_latent, audio_state.denoise_mask)',
        ] : []),
        '        if observer is not None:',
        '            observer(step, video_x, audio_x)',
        '    return video_x, audio_x',
        '',
      ]).join('\n');
    };

    // Upstream dgrauet/ltx-2-mlx (#20707) ports the reference
    // `_ancestral_euler_denoising_loop` driver: the sample advances through a
    // per-loop `step_fn(` closure, so there is no module-level step to hook.
    const upstreamSamplersPy = ({ nativeReapply }) => [
      'from ltx_core_mlx.conditioning.types.latent_cond import LatentState, Vec, apply_denoise_mask',
      '',
      '',
      'def euler_step(sample, denoised, sigma, sigma_next):',
      '    return Vec(denoised)',
      '',
      '',
      'def _ancestral_euler_denoising_loop(sigmas, video_state, audio_state, transformer, *, step_fn, draw_noise):',
      '    video_x = video_state.latent',
      '    for sigma, sigma_next in zip(sigmas[:-1], sigmas[1:]):',
      '        video_x0 = apply_denoise_mask(transformer(video_x), video_state.clean_latent, video_state.denoise_mask)',
      '        video_x_next = step_fn(sample=video_x, denoised_sample=video_x0)',
      ...(nativeReapply ? [
        '        if draw_noise:',
        '            video_x_next = apply_denoise_mask(video_x_next, video_state.clean_latent, video_state.denoise_mask)',
      ] : []),
      '        video_x = video_x_next',
      '    return video_x',
      '',
    ].join('\n');

    const installFakePin = (opts = {}) => [
      'import atexit, shutil, sys, tempfile',
      'from pathlib import Path',
      'root = Path(tempfile.mkdtemp())',
      // The pin dir must outlive this snippet (later snippets in the same
      // `-c` invocation import from it), so it can't be removed inline —
      // clean it when the interpreter exits instead (#9032). Each
      // installFakePin() call spawns its own `python3 -c ...` process
      // (runPython -> execFileSync), so this fires once per test.
      'atexit.register(shutil.rmtree, root, ignore_errors=True)',
      'for pkg in ("ltx_core_mlx", "ltx_core_mlx/conditioning", "ltx_core_mlx/conditioning/types",',
      '            "ltx_pipelines_mlx", "ltx_pipelines_mlx/utils"):',
      '    (root / pkg).mkdir(parents=True, exist_ok=True)',
      '    (root / pkg / "__init__.py").write_text("")',
      `(root / "ltx_core_mlx/conditioning/types/latent_cond.py").write_text(${JSON.stringify(LATENT_COND_PY)})`,
      `(root / "ltx_pipelines_mlx/utils/samplers.py").write_text(${JSON.stringify(opts.upstream ? upstreamSamplersPy(opts) : samplersPy(opts))})`,
      'sys.path.insert(0, str(root))',
      'for name in [m for m in sys.modules if m.startswith(("ltx_core_mlx", "ltx_pipelines_mlx"))]:',
      '    sys.modules.pop(name, None)',
    ];

    // The render the invariant is about: --mode image with a source image.
    const IMAGE_ARGS = 'args = SimpleNamespace(mode="image", image="/tmp/frame-one.png")';

    // A model that predicts 0.0 everywhere, so any token the mask does NOT pin
    // moves and any token it DOES pin can only move via the renoise — which is
    // exactly the drift under test.
    const RUN_LOOP = [
      'from ltx_pipelines_mlx.utils import samplers',
      'from ltx_core_mlx.conditioning.types.latent_cond import LatentState, Vec',
      'video = LatentState(Vec([7.0, 1.0, 1.0, 1.0]), Vec([7.0, 0.0, 0.0, 0.0]), Vec([0.0, 1.0, 1.0, 1.0]))',
      'audio = LatentState(Vec([0.2, 0.2, 0.2]), Vec([0.0, 0.0, 0.0]), Vec([1.0, 1.0, 1.0]))',
      'def model(v, a, sigma):',
      '    return (Vec(0.0 for _ in v), Vec(0.0 for _ in a))',
      'anchors, audio_trace = [], []',
      'def observer(step, video_x, audio_x):',
      '    anchors.append(round(video_x[0], 6))',
      '    audio_trace.append([round(t, 6) for t in audio_x])',
      'samplers.ancestral_denoise_loop(model, video, audio, [1.0, 0.6, 0.3, 0.0], observer=observer)',
    ];

    const runAnchor = (body) => JSON.parse(runPython(`${importRunner}\n${[
      'from types import SimpleNamespace',
      ...body,
    ].join('\n')}`));

    it('keeps the anchor exactly clean at every step on a pin that renoises it away', () => {
      const result = runAnchor([
        ...installFakePin(),
        IMAGE_ARGS,
        'import contextlib, io, json',
        'err = io.StringIO()',
        'with contextlib.redirect_stderr(err):',
        '    mechanism = runner.enforce_i2v_anchor_invariant(args)',
        ...RUN_LOOP,
        'print(json.dumps({"mechanism": mechanism, "anchors": anchors, "audio": audio_trace,',
        '                  "status": err.getvalue().strip()}))',
      ]);
      expect(result.mechanism).toBe('hook');
      // Two nonterminal steps; the terminal one is not observed because the
      // loop breaks on it — and a terminal-only match is precisely the bug.
      expect(result.anchors).toEqual([7, 7]);
      expect(result.status).toMatch(/STATUS:.*frame-one anchor/i);
    });

    it('accepts the upstream driver when it re-applies the mask after its step', () => {
      const result = runAnchor([
        ...installFakePin({ upstream: true, nativeReapply: true }),
        IMAGE_ARGS,
        'import json',
        'print(json.dumps({"mechanism": runner.enforce_i2v_anchor_invariant(args)}))',
      ]);
      expect(result.mechanism).toBe('native');
    });

    // No module-level step exists to wrap, so a driver that forgets the
    // post-renoise mask has no compatibility hook: the render is refused.
    it('refuses an upstream-shaped driver that does not re-apply the mask', () => {
      const output = runPython(`${importRunner}\n${[
        'from types import SimpleNamespace',
        ...installFakePin({ upstream: true, nativeReapply: false }),
        IMAGE_ARGS,
        'try:',
        '    runner.enforce_i2v_anchor_invariant(args)',
        'except SystemExit as exc:',
        '    print("REFUSED", "ancestral" in str(exc))',
        'from ltx_pipelines_mlx.utils import samplers',
        'print("hooked", hasattr(samplers, "ancestral_euler_step"))',
      ].join('\n')}`);
      expect(output.trim().split(/\r?\n/)).toEqual(['REFUSED True', 'hooked False']);
    });

    // main() calls this once, but a second install must not nest the wrappers:
    // a nested recorder would keep re-recording its own wrapper output and the
    // seam would drift from the one function the invariant is proven against.
    it('installs the hook at most once', () => {
      const result = runAnchor([
        ...installFakePin(),
        IMAGE_ARGS,
        "import contextlib, io, json",
        "with contextlib.redirect_stderr(io.StringIO()):",
        "    first = runner.enforce_i2v_anchor_invariant(args)",
        "    second = runner.enforce_i2v_anchor_invariant(args)",
        "from ltx_pipelines_mlx.utils import samplers",
        "nested = getattr(samplers.ancestral_euler_step.__wrapped__, \"__wrapped__\", None) is not None",
        ...RUN_LOOP,
        'print(json.dumps({"first": first, "second": second, "nested": nested, "anchors": anchors}))',
      ]);
      expect([result.first, result.second]).toEqual(['hook', 'hook']);
      expect(result.nested).toBe(false);
      expect(result.anchors).toEqual([7, 7]);
    });

    // Without the hook the same loop drifts — otherwise the case above would
    // pass against a sampler that never had the defect.
    it('drifts off the anchor when nothing enforces the invariant', () => {
      const result = runAnchor([
        ...installFakePin(),
        'import json',
        ...RUN_LOOP,
        'print(json.dumps({"anchors": anchors, "audio": audio_trace}))',
      ]);
      expect(result.anchors[0]).not.toBe(7);
      expect(result.anchors[1]).not.toBe(7);
    });

    // The generated (uniform-mask) latent is what a T2V render is made of
    // end to end: the hook must not perturb a single token of it.
    it('leaves a fully generated latent byte-identical', () => {
      const [hooked, plain] = [true, false].map((enforce) => runAnchor([
        ...installFakePin(),
        IMAGE_ARGS,
        'import contextlib, io, json',
        ...(enforce ? [
          'with contextlib.redirect_stderr(io.StringIO()):',
          '    runner.enforce_i2v_anchor_invariant(args)',
        ] : []),
        ...RUN_LOOP,
        'print(json.dumps({"audio": audio_trace}))',
      ]));
      expect(hooked.audio).toEqual(plain.audio);
    });

    // A pin that already re-applies the mask after its own renoise is used as
    // it ships — no wrapper, so nothing PortOS wrote can drift from upstream.
    it('uses a pin that already preserves conditioned tokens, unpatched', () => {
      const result = runAnchor([
        ...installFakePin({ nativeReapply: true }),
        IMAGE_ARGS,
        'import json',
        'mechanism = runner.enforce_i2v_anchor_invariant(args)',
        'from ltx_pipelines_mlx.utils import samplers',
        'patched = [f.__name__ for f in (samplers.ancestral_euler_step, samplers.apply_denoise_mask)',
        '           if getattr(f, "__wrapped__", None) is not None]',
        ...RUN_LOOP,
        'print(json.dumps({"mechanism": mechanism, "patched": patched, "anchors": anchors}))',
      ]);
      expect(result.mechanism).toBe('native');
      expect(result.patched).toEqual([]);
      expect(result.anchors).toEqual([7, 7]);
    });

    // The LTX-2.3 pin: plain Euler, no mid-denoise renoise, so the anchor holds
    // by construction and its sampler must be left exactly as it was.
    it('is not required on a pin with no ancestral sampler', () => {
      const result = runAnchor([
        ...installFakePin({ ancestral: false }),
        IMAGE_ARGS,
        'import json',
        'from ltx_pipelines_mlx.utils import samplers',
        'before = samplers.euler_step',
        'mechanism = runner.enforce_i2v_anchor_invariant(args)',
        'print(json.dumps({"mechanism": mechanism, "untouched": samplers.euler_step is before}))',
      ]);
      expect(result.mechanism).toBe('not-required');
      expect(result.untouched).toBe(true);
    });

    // Every other mode keeps the argv-for-argv behavior it had before this
    // contract existed — the seam is not even probed.
    it.each(['text', 'fflf', 'extend', 'a2v', 'ic'])('leaves --mode %s alone', (mode) => {
      const result = runAnchor([
        ...installFakePin(),
        `args = SimpleNamespace(mode=${JSON.stringify(mode)}, image="/tmp/frame-one.png")`,
        'import json',
        'from ltx_pipelines_mlx.utils import samplers',
        'before = (samplers.ancestral_euler_step, samplers.apply_denoise_mask)',
        'mechanism = runner.enforce_i2v_anchor_invariant(args)',
        'after = (samplers.ancestral_euler_step, samplers.apply_denoise_mask)',
        'print(json.dumps({"mechanism": mechanism, "untouched": before == after}))',
      ]);
      expect(result.mechanism).toBe('not-required');
      expect(result.untouched).toBe(true);
    });

    // The hook learns each latent's conditioning by wrapping the loop's own
    // apply_denoise_mask call. A fork that inlines that blend never trips the
    // recorder, so installing would report success and preserve nothing —
    // worse than refusing, because the status line reads as a guarantee.
    it('refuses a pin whose loop never crosses the seam the hook wraps', () => {
      const output = runPython(`${importRunner}\n${[
        'from types import SimpleNamespace',
        ...installFakePin({ inlineBlend: true }),
        IMAGE_ARGS,
        'try:',
        '    runner.enforce_i2v_anchor_invariant(args)',
        'except SystemExit as exc:',
        '    print(str(exc))',
        'else:',
        '    raise AssertionError("a pin the hook cannot reach was accepted")',
      ].join('\n')}`);
      expect(output).toMatch(/ancestral \(SDE\) Euler/);
    });

    // Fail closed: a pin that renoises the anchor away and gives PortOS no way
    // to put it back must refuse, not render something that looks fine.
    it('refuses an anchored render the pin cannot hold', () => {
      const output = runPython(`${importRunner}\n${[
        'from types import SimpleNamespace',
        ...installFakePin(),
        'import sys',
        'from ltx_pipelines_mlx.utils import samplers  # noqa: F401 — import before hiding the core',
        'sys.modules["ltx_core_mlx.conditioning.types.latent_cond"] = None',
        IMAGE_ARGS,
        'try:',
        '    runner.enforce_i2v_anchor_invariant(args)',
        'except SystemExit as exc:',
        '    print(str(exc))',
        'else:',
        '    raise AssertionError("an unpreservable pin was accepted")',
      ].join('\n')}`);
      expect(output).toMatch(/ancestral \(SDE\) Euler/);
      expect(output).toMatch(/setup-image-video\.sh/);
    });
  });
});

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

// A Music Video supplied-audio window is cut to (numFrames - 1) / fps on the
// federated wire, one frame short of the num_frames / fps the A2V pipeline
// slices tokens for. Unpadded, LTX dies in RoPE with a broadcast error.
describe.skipIf(!pyBin || !hasFfmpeg)('generate_ltx2.py a2v audio coverage', () => {
  it('re-cuts the window from its offset and pads it past the clip with silence', () => {
    const out = runPython(`${importRunner}
import subprocess, tempfile, wave, os
tmp = tempfile.mkdtemp()
src = os.path.join(tmp, "song.wav")
subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6",
                "-ac", "2", "-c:a", "pcm_s16le", "-y", src], check=True)
# The window starts 2s in and holds (97 - 1) / 24 = 4.0s of audio in the song.
path, start, temp = runner.a2v_audio_covering_clip(src, 2.0, 97, 24.0, tmp)
with wave.open(path) as w:
    print(round(w.getnframes() / w.getframerate(), 4), start, temp == path)
# The tail is silence once the song runs out (a 1s source, a 97-frame clip).
short = os.path.join(tmp, "short.wav")
subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1",
                "-ac", "2", "-c:a", "pcm_s16le", "-y", short], check=True)
path, _, _ = runner.a2v_audio_covering_clip(short, 0.0, 97, 24.0, tmp)
with wave.open(path) as w:
    w.setpos(w.getnframes() - 1)
    print(round(w.getnframes() / w.getframerate(), 4), w.readframes(1) == b"\\x00" * 4)
# A direct upload: the server rounds a 4.6s file UP to 113 frames (4.708s),
# so the audio trails the clip; the pad follows the final frame count.
upload = os.path.join(tmp, "upload.wav")
subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4.6",
                "-ac", "2", "-c:a", "pcm_s16le", "-y", upload], check=True)
path, _, _ = runner.a2v_audio_covering_clip(upload, 0.0, 113, 24.0, tmp)
with wave.open(path) as w:
    print(round(w.getnframes() / w.getframerate(), 4))
import shutil
shutil.rmtree(tmp)
`);
    // num_frames / 24 + 0.25s of tail, offset consumed into the cut.
    expect(out.trim().split(/\r?\n/)).toEqual(['4.2917 0.0 True', '4.2917 True', '4.9583']);
  });
});

describe.skipIf(!pyBin)('generate_ltx2.py split prompt residency (#13613)', () => {
  // These catch lazy weight retention, preloading through BasePipeline, CFG
  // lane cleanup and policy leakage across deliveries at the shared boundary.
  it.each(['markers-before', 'markers-after', 'gemma3', 'failures', 'upstream'])('preserves embeddings and resource lifetimes: %s', (scenario) => {
    const result = JSON.parse(runPython(`${importRunner}
import runpy, json
fixture = runpy.run_path(str(script.parent.parent / 'fixtures' / 'ltx_prompt_encoding.py'))
print(json.dumps(fixture['exercise'](runner, ${JSON.stringify(scenario)})))
`));
    expect(result.equivalent).toBe(true);
    expect(result.balancedMarkers).toBe(true);
    expect(result.report).toMatchObject({ pipeline: 'ic-lora', active: true, encodePolicy: { mode: 'split' } });
  });

  it('requires reassessing the lifecycle whenever the runtime is re-pinned', () => {
    const runtimes = readFileSync(new URL('../../server/services/videoGen/runtimeRegistry.js', import.meta.url), 'utf8');
    const expected = runtimes.match(/export const LTX25_EXPECTED_REVISION = '([a-f0-9]+)'/)[1];
    expect(runPython(`${importRunner}\nprint(runner._SPLIT_PROMPT_REVISION)`).trim()).toBe(expected);
  });

  it('refuses to report a configured split that no prompt actually used', () => {
    const output = runPython(`${importRunner}
runner._STREAMING_POLICY = {"active": True}
runner._PROMPT_ENCODE_POLICY = {"mode": "split", "calls": 0}
try:
    runner.report_streaming_policy()
except RuntimeError as exc:
    print(str(exc))
else:
    raise AssertionError('unused optimization reported')
`);
    expect(output).toContain('no prompt reached the adapter');
  });

  it('refuses uninspected source, including missing source, before construction', () => {
    const output = runPython(`${importRunner}
from types import SimpleNamespace
import tempfile, hashlib
try:
    runner._split_prompt_runtime_supported(SimpleNamespace())
except RuntimeError as exc:
    assert 'unsupported' in str(exc)
else:
    raise AssertionError('missing source accepted')
with tempfile.TemporaryDirectory() as tmp:
    source = Path(tmp) / 'blocks.py'
    source.write_text('inspected fixture')
    blocks = SimpleNamespace(__file__=str(source))
    runner._SPLIT_PROMPT_BLOCKS = {hashlib.sha256(source.read_bytes()).hexdigest(): 'upstream'}
    assert runner._split_prompt_runtime_supported(blocks)
    assert runner._split_prompt_lifecycle(blocks) == 'upstream'
    source.write_text('locally changed source')
    try:
        runner._split_prompt_runtime_supported(blocks)
    except RuntimeError:
        pass
    else:
        raise AssertionError('modified source accepted')
    runner._LEGACY_PROMPT_BLOCKS_SHA256 = hashlib.sha256(source.read_bytes()).hexdigest()
    assert runner._split_prompt_runtime_supported(blocks) is False
print('verified')
`);
    expect(output.trim()).toBe('verified');
  });
});

// generate_ltx2_teacache_test.py covers the TeaCache monkey patches; nothing
// else runs it, so this wrapper is its only CI entry point.
describe.skipIf(!pyBin)('generate_ltx2_teacache_test.py unit suite', () => {
  it('passes the unittest suite', () => {
    expect(() => execFileSync(pyBin, [fileURLToPath(new URL('./generate_ltx2_teacache_test.py', import.meta.url))], {
      encoding: 'utf8', timeout: PY_SUBPROCESS_TIMEOUT_MS, stdio: 'pipe',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);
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

  it('refuses a substituted conditioner on a PromptEncoder with no resolution seam', () => {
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

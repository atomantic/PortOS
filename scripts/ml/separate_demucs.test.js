import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEMUCS_REVISIONS, modePlans } from '../../server/lib/music/demucsStemModes.js';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS, resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(import.meta.dirname, 'separate_demucs.py');
const python = resolveTestPython();

// Stub packages stand in for demucs 4.1.0, safetensors, PyYAML and the Hub. A
// "checkpoint" is JSON holding the safetensors metadata; every download,
// instantiation and import of a metadata-named module is logged.
const STUBS = {
  'huggingface_hub.py': `
import os, pathlib
def hf_hub_download(repo, filename, **kwargs):
    log('download', repo, filename, kwargs)
    return str(pathlib.Path(os.environ['FIXTURES']) / filename)
`,
  'yaml.py': `
import json
def safe_load(file): return json.load(file)
`,
  'safetensors.py': `
import json
class safe_open:
    def __init__(self, path, framework):
        assert framework == 'pt'
        self.data = json.loads(open(path).read())
    def __enter__(self): return self
    def __exit__(self, *exc): return False
    def metadata(self): return self.data
    def keys(self): return ['weight']
    def get_tensor(self, key): return 1
`,
  'evil.py': "log('import', 'evil')\nclass Model: pass\n",
  'demucs/__init__.py': '',
  'demucs/hf.py': `
def _decode_json(value): return value
def get_hf_model(*a): raise AssertionError('get_hf_model')
def load_safetensors_model(*a): raise AssertionError('load_safetensors_model')
`,
  'demucs/pretrained.py': "def get_model(*a, **k): raise AssertionError('get_model')\n",
  'demucs/repo.py': "def RemoteRepo(*a): raise AssertionError('RemoteRepo')\n",
  'demucs/htdemucs.py': 'class HTDemucs: pass\n',
  'demucs/states.py': `
from demucs.htdemucs import HTDemucs
def load_model(package):
    assert package['klass'] is HTDemucs and package['args'] == []
    log('instantiate')
    return package['kwargs']
`,
  'demucs/apply.py': `
class BagOfModels:
    audio_channels, samplerate = 2, 44100
    def __init__(self, models, weights, segment):
        self.sources = models[0]['sources']
        log('bag', len(models), weights)
    def eval(self): pass
`,
  'demucs/api.py': `
class Separator:
    def __init__(self, model, device, progress):
        assert progress is True
        self._load_model()
        log('separator', model, device)
    def _load_model(self): raise AssertionError('unverified model load')
    @property
    def samplerate(self): return self._samplerate
    def separate_audio_file(self, path):
        return None, {name: index + 1 for index, name in enumerate(self._model.sources)}
`,
  'demucs/audio.py': `
def save_audio(source, path, samplerate):
    assert samplerate == 44100
    path.write_text(str(source))
`,
};

const DRIVER = `
import json, os, pathlib, subprocess, sys, tempfile
script, scenario, stubs = sys.argv[1], json.loads(sys.argv[2]), json.loads(sys.argv[3])
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    events = root / 'events.jsonl'
    prelude = 'import json as _json\\ndef log(*event):\\n    with open(%r, "a") as f: f.write(_json.dumps(event) + "\\\\n")\\n' % str(events)
    for name, source in stubs.items():
        target = root / 'stubs' / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(prelude + source)
    fixtures = root / 'fixtures'
    fixtures.mkdir()
    for name, content in scenario['files'].items():
        (fixtures / name).write_text(json.dumps(content))
    audio = root / 'song.wav'
    audio.write_bytes(b'fixture audio')
    out = root / 'out'
    env = dict(os.environ, PYTHONPATH=str(root / 'stubs'), FIXTURES=str(fixtures), PYTHONDONTWRITEBYTECODE='1')
    result = subprocess.run([sys.executable, script, *scenario['args'], '-d', 'cpu', '-o', str(out), str(audio)],
                            capture_output=True, text=True, env=env)
    print(json.dumps({
        'status': result.returncode, 'stderr': result.stderr,
        'events': [json.loads(line) for line in events.read_text().splitlines()] if events.exists() else [],
        'outputs': {p.relative_to(out).as_posix(): p.read_text() for p in out.rglob('*.wav')},
    }))
`;

const SOURCES = ['drums', 'bass', 'other', 'vocals'];
const signatures = { htdemucs_ft: ['f7e0c4bc', 'd12395a8', '92cfc3b6', '04573f0d'], htdemucs_6s: ['5c90dfd2'] };
const metadata = (overrides = {}) => ({
  klass: 'demucs.htdemucs.HTDemucs', args: '[]', kwargs: JSON.stringify({ sources: SOURCES }), ...overrides,
});

function run({ model = 'htdemucs_ft', revision = DEMUCS_REVISIONS[model], flags = [], members = signatures[model], tamper } = {}) {
  const files = { [`${model}.yaml`]: { models: members, weights: 'fixture-weights' } };
  for (const signature of signatures[model] ?? []) files[`${signature}.safetensors`] = metadata();
  // Tamper with the LAST member so nothing may be instantiated before it.
  if (tamper) files[`${signatures[model].at(-1)}.safetensors`] = metadata(tamper);
  const scenario = { files, args: [...flags, '-n', model, '--revision', revision ?? ''] };
  return JSON.parse(execFileSync(python, ['-c', DRIVER, script, JSON.stringify(scenario), JSON.stringify(STUBS)], {
    encoding: 'utf8', timeout: PY_SUBPROCESS_TIMEOUT_MS,
  }));
}

const of = (result, kind) => result.events.filter(([name]) => name === kind);

describe.skipIf(!python)('pinned Demucs runner', () => {
  it.each(Object.keys(signatures))('downloads %s at its pinned commit without a token', (model) => {
    const result = run({ model });
    expect(result.status, result.stderr).toBe(0);
    const repo = `adefossez/${model === 'htdemucs_ft' ? 'HTDemucs-ft' : 'HTDemucs-6s'}`;
    expect(of(result, 'download')).toEqual([`${model}.yaml`, ...signatures[model].map((s) => `${s}.safetensors`)]
      .map((file) => ['download', repo, file, { revision: DEMUCS_REVISIONS[model], token: false }]));
    expect(of(result, 'instantiate')).toHaveLength(signatures[model].length);
    expect(of(result, 'bag')).toEqual([['bag', signatures[model].length, 'fixture-weights']]);
    expect(Object.keys(result.outputs).sort()).toEqual(SOURCES.map((stem) => `${model}/song/${stem}.wav`).sort());
  }, PY_TEST_TIMEOUT_MS);

  it('writes the selected stem and the sum of the others', () => {
    const result = run({ flags: modePlans['vocals-2'].flags });
    expect(result.status, result.stderr).toBe(0);
    expect(result.outputs).toEqual({ 'htdemucs_ft/song/vocals.wav': '4', 'htdemucs_ft/song/no_vocals.wav': '6' });
  }, PY_TEST_TIMEOUT_MS);

  it.each([
    ['another class', { klass: 'evil.Model' }, 'unexpected model class'],
    ['a structure entry', { structure: '{"_class": "evil.Model"}' }, 'unexpected structure metadata'],
    ['positional arguments', { args: '[1]' }, 'unexpected positional model arguments'],
  ])('refuses a checkpoint naming %s before importing or instantiating anything', (_label, tamper, message) => {
    const result = run({ tamper });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(of(result, 'import')).toEqual([]);
    expect(of(result, 'instantiate')).toEqual([]);
    expect(result.outputs).toEqual({});
  }, PY_TEST_TIMEOUT_MS);

  it('refuses a bag with other members before fetching any checkpoint', () => {
    const result = run({ members: ['f7e0c4bc'] });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('does not list the expected models');
    expect(of(result, 'download')).toHaveLength(1);
  }, PY_TEST_TIMEOUT_MS);

  it.each([
    ['an unknown model', { model: 'htdemucs', revision: 'a'.repeat(40) }],
    ['a floating revision', { revision: 'main' }],
  ])('refuses %s before any download', (_label, options) => {
    const result = run(options);
    expect(result.status).toBe(2);
    expect(result.events).toEqual([]);
  }, PY_TEST_TIMEOUT_MS);

  it('has a pin for every planned model', () => {
    expect(Object.keys(DEMUCS_REVISIONS).sort()).toEqual([...new Set(Object.values(modePlans).map((p) => p.model))].sort());
  });
});

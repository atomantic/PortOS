import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MUSCRIPTOR_BEAT_CHECKPOINT, MUSCRIPTOR_REVISIONS } from '../../server/lib/muscriptorModels.js';
import { resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(import.meta.dirname, 'transcribe_muscriptor.py');
const python = resolveTestPython();

// Match the published muscriptor 0.4.0 API: transcribe_and_postprocess returns
// (MIDI bytes, optional beat grid). Deliberately no transcribe_to_midi method:
// the old runner called that nonexistent method after loading the weights.
const run = (scenario) => JSON.parse(execFileSync(python, ['-c', `
import json, pathlib, subprocess, sys, tempfile
script, scenario, revision, beat_revision = sys.argv[1:]
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp)
    audio = root / 'input.wav'
    if scenario != 'missing-input':
        audio.write_bytes(b'fixture audio')
    output = root / 'nested' / 'result.mid'
    package = root / 'muscriptor'
    (package / 'utils').mkdir(parents=True)
    (package / '__init__.py').write_text('from muscriptor.transcription_model import TranscriptionModel')
    (package / 'utils' / '__init__.py').write_text('')
    (package / 'utils' / 'beats.py').write_text('def detect_grid(wav, sr, checkpoint="final0"): return checkpoint')
    (package / 'transcription_model.py').write_text('''
import json, os
from pathlib import Path
from muscriptor.utils.beats import detect_grid
def record(entry):
    with open(os.environ['FIXTURE_LOG'], 'a') as fh:
        fh.write(json.dumps(entry) + chr(10))
class TranscriptionModel:
    @classmethod
    def load_model(cls, weights_path):
        assert (weights_path.parent / 'config.json').is_file()
        record(['load_model', weights_path.relative_to(os.environ['HF_HUB_CACHE']).as_posix()])
        return cls()
    def transcribe_and_postprocess(self, audio):
        assert Path(audio).read_bytes() == b'fixture audio'
        record(['detect_grid', Path(detect_grid(None, 16000)).relative_to(os.environ['HF_HUB_CACHE']).as_posix()])
        SCENARIO
'''.replace('SCENARIO', {
        'empty': 'return b"", None',
        'failure': 'raise RuntimeError("fixture transcription failed")',
        'odd-grid': 'return bytes.fromhex("4d546864000000060000000100604d54726b0000000400ff2f00"), [[0.5, 1], [float("nan"), 2], [1.0, True]]',
        'no-grid': 'return bytes.fromhex("4d546864000000060000000100604d54726b0000000400ff2f00"), object()',
    }.get(scenario, 'return bytes.fromhex("4d546864000000060000000100604d54726b0000000400ff2f00"), {"bpm": 120}')))
    (root / 'soundfile.py').write_text('''
class LibsndfileError(Exception): pass
def info(path):
    if UNSUPPORTED:
        raise LibsndfileError("fixture unsupported audio")
'''.replace('UNSUPPORTED', str(scenario == 'unsupported-audio')))
    installed = '0.2.1' if scenario == 'stale-runtime' else '0.4.0'
    metadata = root / f'muscriptor-{installed}.dist-info'
    metadata.mkdir()
    (metadata / 'METADATA').write_text(f'Name: muscriptor\\nVersion: {installed}\\n')
    hub = root / 'huggingface_hub'
    hub.mkdir()
    (hub / '__init__.py').write_text('''
import json, os
from pathlib import Path
from huggingface_hub.errors import GatedRepoError
def _path(repo, name, revision):
    return Path(os.environ['HF_HUB_CACHE']) / repo.replace('/', '--') / revision / name
def try_to_load_from_cache(repo_id, filename, revision=None):
    path = _path(repo_id, filename, revision)
    return str(path) if path.is_file() else None
def hf_hub_download(repo_id, filename, revision=None, token=None):
    with open(os.environ['FIXTURE_LOG'], 'a') as fh:
        fh.write(json.dumps(['download', repo_id, filename, revision, token]) + chr(10))
    if os.environ['FIXTURE_SCENARIO'] == 'gated':
        error = GatedRepoError('gated fixture')
        error.repo_id = repo_id
        raise error
    path = _path(repo_id, filename, revision)
    path.parent.mkdir(parents=True, exist_ok=True)
    if not path.exists():
        path.write_bytes(b'tampered' if os.environ['FIXTURE_SCENARIO'] == 'bad-digest' else b'fixture weights')
    return str(path)
''')
    if scenario == 'cached':
        for repo, rev, name in [('MuScriptor--muscriptor-small', revision, 'config.json'), ('MuScriptor--muscriptor-small', revision, 'model.safetensors'), ('MuScriptor--assets', beat_revision, 'beat_this-final0.ckpt')]:
            path = root / 'hf-cache' / repo / rev / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'fixture weights')
    (hub / 'errors.py').write_text('class HfHubHTTPError(Exception): pass\\nclass RepositoryNotFoundError(HfHubHTTPError): pass\\nclass GatedRepoError(RepositoryNotFoundError): pass\\n')
    env = __import__('os').environ.copy()
    log = root / 'calls.jsonl'
    env.update(HF_HOME=str(root / 'hf-home'), HF_HUB_CACHE=str(root / 'hf-cache'), PYTHONPATH=str(root), FIXTURE_LOG=str(log), FIXTURE_SCENARIO=scenario)
    sha256 = __import__('hashlib').sha256(b'fixture weights').hexdigest()
    result = subprocess.run([sys.executable, script, '--audio', str(audio), '--output', str(output), '--model', 'small', '--revision', revision, '--beat-revision', beat_revision, '--beat-sha256', sha256], capture_output=True, text=True, env=env)
    calls = [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []
    bad_copy = (root / 'hf-cache' / 'MuScriptor--assets' / beat_revision / 'beat_this-final0.ckpt').exists()
    print(json.dumps({'calls': calls, 'beatCached': bad_copy, 'status': result.returncode, 'stdout': result.stdout, 'stderr': result.stderr, 'output': output.read_bytes().hex() if output.exists() else None, 'path': str(output)}))
`, script, scenario, MUSCRIPTOR_REVISIONS.small, MUSCRIPTOR_BEAT_CHECKPOINT.revision], { encoding: 'utf8' }));

describe.skipIf(!python)('MuScriptor transcription CLI', () => {
  it('uses the published tuple API and writes MIDI bytes, not the beat grid', () => {
    const result = run('success');
    expect(result.status).toBe(0);
    expect(result.output).toBe('4d546864000000060000000100604d54726b0000000400ff2f00');
    expect(JSON.parse(result.stdout.trim().replace(/^RESULT:/, ''))).toEqual({
      output: result.path, model: 'small', bytes: 26, beatGrid: { bpm: 120 },
    });
    expect(result.stderr.trim().split(/\r?\n/)).toEqual([
      'STAGE:import-runtime', 'STAGE:download-model:small',
      'STAGE:transcribe:input.wav', 'STAGE:write-midi', 'STAGE:done',
    ]);
  });

  it('keeps finite beat-grid values and reports an unknown grid as null', () => {
    const payload = (scenario) => JSON.parse(run(scenario).stdout.trim().replace(/^RESULT:/, ''));
    expect(payload('odd-grid').beatGrid).toEqual([[0.5, 1], [2], [1]]);
    expect(payload('no-grid').beatGrid).toBeNull();
  });

  it('does not publish an empty MIDI result even when the API returns a tuple', () => {
    const result = run('empty');
    expect(result.status).toBe(1);
    expect(result.output).toBeNull();
    expect(result.stdout).not.toContain('RESULT:');
    expect(result.stderr).toContain('ERROR: muscriptor returned no MIDI data');
    expect(result.stderr).not.toContain('STAGE:write-midi');
  });

  it('preserves transcription failures without creating an output or success marker', () => {
    const result = run('failure');
    expect(result.status).not.toBe(0);
    expect(result.output).toBeNull();
    expect(result.stdout).not.toContain('RESULT:');
    expect(result.stderr).toContain('USER_ERROR:unknown');
    expect(result.stderr).toContain('fixture transcription failed');
    expect(result.stderr).not.toContain('STAGE:write-midi');
  });

  it('refuses missing audio before loading the runtime', () => {
    const result = run('missing-input');
    expect(result.status).toBe(2);
    expect(result.output).toBeNull();
    expect(result.stderr).toContain('ERROR: audio file not found');
    expect(result.stderr).not.toContain('STAGE:import-runtime');
  });

  it('requests decoding before loading model weights when libsndfile cannot open audio', () => {
    const result = run('unsupported-audio');
    expect(result.status).toBe(1);
    expect(result.stdout.trim()).toBe('AUDIO_DECODE_REQUIRED');
    expect(result.stderr).not.toContain('STAGE:download-model');
  });

  it('reports both versions and a repair action before loading a stale runtime', () => {
    const result = run('stale-runtime');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MuScriptor version mismatch (installed 0.2.1, expected 0.4.0)');
    expect(result.stderr).toContain('Start the MIDI transcription again in PortOS to repair the runtime.');
    expect(result.stderr).not.toContain('STAGE:download-model');
  });

  it('loads only the pinned, verified local files, keeping the HF token off the public repo', () => {
    const small = MUSCRIPTOR_REVISIONS.small;
    const beat = MUSCRIPTOR_BEAT_CHECKPOINT.revision;
    expect(run('success').calls).toEqual([
      ['download', 'MuScriptor/muscriptor-small', 'config.json', small, null],
      ['download', 'MuScriptor/muscriptor-small', 'model.safetensors', small, null],
      ['download', 'MuScriptor/assets', 'beat_this-final0.ckpt', beat, false],
      ['load_model', `MuScriptor--muscriptor-small/${small}/model.safetensors`],
      ['detect_grid', `MuScriptor--assets/${beat}/beat_this-final0.ckpt`],
    ]);
    expect(run('cached').stderr).toContain('STAGE:load-model:small');
  });

  it('refuses and removes a beat checkpoint whose digest does not match', () => {
    const result = run('bad-digest');
    expect(result.status).toBe(1);
    expect(result.output).toBeNull();
    expect(result.beatCached).toBe(false);
    expect(result.stderr).toContain('failed its SHA-256 check');
    expect(result.calls.map(([kind]) => kind)).toEqual(['download', 'download', 'download']);
  });

  it('reports a gated model repo so the client can link its license page', () => {
    const result = run('gated');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('USER_ERROR:gated_repo:MuScriptor/muscriptor-small');
  });
});

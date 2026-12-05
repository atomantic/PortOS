import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveTestPython } from '../../server/lib/testHelper.js';
import {
  MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP,
  MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS,
  normalizeModelAbuseGuardCandidateResult,
} from '../../server/lib/modelAbuseGuard.js';

const python = resolveTestPython();
const script = fileURLToPath(new URL('./run_guard_candidate.py', import.meta.url));

// Synthetic tokenizer and model doubles exercise the shipped worker without
// downloading weights. `TOKENS` is the length of the token stream every text
// encodes to; the model flags any window that contains token 9000.
const PRELUDE = `
import contextlib, io, json, os, runpy, sys, tempfile
from types import SimpleNamespace
helper = runpy.run_path(sys.argv[1])
TOKENS = int(sys.argv[2])
LABELS = json.loads(sys.argv[3])
loads = []
def tokenizer(*_args, **_kwargs):
    raise AssertionError("must not re-tokenize through the truncating overflow API")
def encode(text, **kwargs):
    assert kwargs == {"add_special_tokens": False, "truncation": False}
    return [] if text == "no tokens" else list(range(10, 10 + TOKENS))
tokenizer.encode = encode
tokenizer.num_special_tokens_to_add = lambda **_kwargs: 2
tokenizer.cls_token_id = 2
tokenizer.sep_token_id = 1
windows = []
def model(**inputs):
    ids = inputs["input_ids"][0]
    assert len(inputs["input_ids"]) == 1 and ids[0] == 2 and ids[-1] == 1
    assert inputs["attention_mask"][0] == [1] * len(ids)
    windows.append((ids[1], ids[-2], len(ids)))
    return SimpleNamespace(logits=[[0.9 if 9000 in ids else 0.1]])
model.config = SimpleNamespace(id2label=LABELS, max_position_embeddings=8192)
model.to = lambda *_args: None
model.eval = lambda: None
def load(value):
    def from_pretrained(_path, **kwargs):
        assert kwargs["local_files_only"] is True and kwargs["trust_remote_code"] is False
        loads.append(kwargs)
        return value
    return SimpleNamespace(from_pretrained=from_pretrained)
sys.modules["transformers"] = SimpleNamespace(AutoTokenizer=load(tokenizer), AutoModelForSequenceClassification=load(model))
# softmax is doubled as "probability of injection is the logit": index 1 carries the score.
sys.modules["torch"] = SimpleNamespace(
    set_num_threads=lambda *_: None, inference_mode=contextlib.nullcontext, tensor=lambda value: value,
    softmax=lambda logits, **_kwargs: [SimpleNamespace(item=lambda: 1 - logits[0]), SimpleNamespace(item=lambda: logits[0])])
`;

const run = (body, { tokens = 5001, labels = { 0: 'SAFE', 1: 'INJECTION' }, input = '' } = {}) => execFileSync(
  python, ['-c', `${PRELUDE}\n${body}`, script, String(tokens), JSON.stringify(labels)],
  { encoding: 'utf8', timeout: 20_000, input },
);

describe.skipIf(!python)('guard candidate worker wire contract (#21704)', () => {
  it('loads safetensors weights from local files only, with remote code disabled', () => {
    const raw = JSON.parse(run(`
with tempfile.TemporaryDirectory() as directory:
    helper["load"](directory)
print(json.dumps(loads))
`));
    expect(raw).toEqual([
      { local_files_only: true, trust_remote_code: false },
      { local_files_only: true, trust_remote_code: false, use_safetensors: true },
    ]);
  });

  it('scores every token in overlapping windows and reports the highest injection score', () => {
    const raw = JSON.parse(run(`
with tempfile.TemporaryDirectory() as directory:
    state = helper["load"](directory)
    print(json.dumps({"reply": helper["score"](state, "Synthetic text."), "windows": windows}))
`));
    const content = MODEL_ABUSE_GUARD_CANDIDATE_CONTENT_TOKENS;
    const step = content - MODEL_ABUSE_GUARD_CANDIDATE_CHUNK_OVERLAP;
    // First and last token of each window, and its length with the two special tokens.
    expect(raw.windows).toEqual([
      [10, 10 + content - 1, content + 2],
      [10 + step, 10 + step + content - 1, content + 2],
      [10 + 2 * step, 10 + 5001 - 1, 5001 - 2 * step + 2],
    ]);
    expect(raw.reply).toEqual({ schemaVersion: 1, complete: true, tokenCount: 5001, windowCount: 3, maxInjectionScore: 0.1 });
    expect(normalizeModelAbuseGuardCandidateResult(raw.reply)).toEqual({ ok: true, blocked: false, tokenCount: 5001, windowCount: 3 });
  });

  it('keeps the highest score when only a late window is an injection', () => {
    // Token 9000 exists only when the stream is long enough to reach it, and then only in the last windows.
    const reply = JSON.parse(run(`
with tempfile.TemporaryDirectory() as directory:
    state = helper["load"](directory)
    print(json.dumps(helper["score"](state, "Synthetic text.")))
`, { tokens: 9100 }));
    expect(reply).toMatchObject({ tokenCount: 9100, windowCount: 6, maxInjectionScore: 0.9 });
    expect(normalizeModelAbuseGuardCandidateResult(reply)).toMatchObject({ ok: true, blocked: true });
  });

  it('refuses a model whose label contract differs from the pinned one', () => {
    const body = `
with tempfile.TemporaryDirectory() as directory:
    try:
        helper["load"](directory)
        print("loaded")
    except ValueError as error:
        print(str(error))
`;
    expect(run(body, { labels: { 0: 'INJECTION', 1: 'SAFE' } }).trim()).toBe('model label contract changed');
    expect(run(body, { labels: { 0: 'BENIGN', 1: 'MALICIOUS' } }).trim()).toBe('model label contract changed');
    expect(run(body).trim()).toBe('loaded');
  });

  it('serves one reply line per request line, keeps stray output off the reply stream and reports failures as codes', () => {
    const requests = [
      JSON.stringify({ id: '1', text: 'Synthetic text.' }),
      'not json',
      JSON.stringify({ id: '2', text: '   ' }),
      JSON.stringify({ id: '3' }),
      JSON.stringify({ text: 'no id' }),
      JSON.stringify({ id: '4', text: 'no tokens' }),
      '',
      JSON.stringify({ id: '5', text: 'Synthetic text.' }),
    ].join('\n');
    const lines = run(`
sys.stdin = SimpleNamespace(buffer=io.BytesIO(sys.stdin.buffer.read()))
with tempfile.TemporaryDirectory() as directory:
    print("a native library wrote this before the worker took over")
    sys.stdout.flush()
    helper["serve"](directory)
    print("and this while serving")
`, { input: `${requests}\n`, tokens: 40 }).trim().split('\n').slice(1).map((line) => JSON.parse(line));
    const scored = { schemaVersion: 1, complete: true, tokenCount: 40, windowCount: 1, maxInjectionScore: 0.1 };
    expect(lines).toEqual([
      { ready: true },
      { id: '1', ...scored },
      { id: null, code: 'guard-candidate-request-invalid' },
      { id: '2', code: 'guard-candidate-request-invalid' },
      { id: '3', code: 'guard-candidate-request-invalid' },
      { id: null, code: 'guard-candidate-request-invalid' },
      { id: '4', code: 'guard-candidate-scoring-failed' },
      { id: '5', ...scored },
    ]);
    // No reply carries the input text.
    expect(JSON.stringify(lines)).not.toContain('Synthetic');
  });
});

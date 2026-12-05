import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { resolveTestPython } from '../../server/lib/testHelper.js';
const python = resolveTestPython();
const script = fileURLToPath(new URL('./run_laya_mlx.py', import.meta.url));

// Runs the real script in `serve` mode against a stand-in for the upstream
// package: a tokenizer that counts characters, with a 100-token window and a
// 40-token question budget.
const harness = `
import os, runpy, sys
from types import SimpleNamespace
common = SimpleNamespace(
    build_prefix=lambda tok, q, budget: (list(range(len(q['instructions']) + 4)), []),
    render_options=lambda q: q['criteria'],
    serialize_state=lambda state: state,
)
class Tokenizer:
    mask_token = '[MASK]'
    def __call__(self, text, **kwargs):
        return {'input_ids': list(range(len(text)))}
def predict(state, questions):
    if 'explode' in state:
        raise RuntimeError('upstream failed on: ' + state)
    print('predicting ' + '+'.join(questions))
    return {'answers': {key: {'type': 'choice', 'choice': q['criteria'][0]} for key, q in questions.items()}}
def load(model_dir, dtype):
    # Upstream and native libraries print while loading and scoring.
    print('loading weights')
    os.write(1, b'native noise\\n')
    return SimpleNamespace(tok=Tokenizer(), cfg={'max_len': 100, 'head_max_len': 40}, _to_internal=lambda q: q, predict=predict)
sys.modules['laya_mlx'] = SimpleNamespace(load=load)
sys.modules['laya_mlx.common'] = common
sys.argv = [sys.argv[1], 'serve', sys.argv[2]]
runpy.run_path(sys.argv[0], run_name='__main__')
`;

/** Feed request lines to one worker process and return its reply lines. */
function serve(lines, modelDir = dirname(script)) {
  const result = spawnSync(python, ['-c', harness, script, modelDir], {
    input: lines.map(line => `${typeof line === 'string' ? line : JSON.stringify(line)}\n`).join(''),
    encoding: 'utf8',
  });
  return { ...result, replies: result.stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) };
}

const question = (id, overrides = {}) => ({ id, instructions: 'Choose', options: ['one', 'two'], ...overrides });
const request = (id, overrides = {}) => ({ id, premise: 'A short state', questions: [question('decision')], ...overrides });
const tooLong = { code: 'laya-context-too-long' };

it.skipIf(!python)('loads once, answers one reply line per request line, and keeps stdout for replies alone', () => {
  const { replies, stdout, stderr, status } = serve([
    request('1'),
    request('2', { questions: [question('action'), question('priority', { options: ['high', 'low'] })] }),
    '',
    request('3'),
  ]);
  expect(status).toBe(0);
  expect(replies).toEqual([
    { ready: true },
    { id: '1', answers: { decision: { type: 'choice', choice: 'one' } } },
    // Two questions about one premise are one predict call.
    { id: '2', answers: { action: { type: 'choice', choice: 'one' }, priority: { type: 'choice', choice: 'high' } } },
    { id: '3', answers: { decision: { type: 'choice', choice: 'one' } } },
  ]);
  expect(stderr.match(/loading weights/g)).toHaveLength(1);
  expect(stderr).toContain('native noise');
  expect(stderr).toContain('predicting action+priority');
  expect(stdout).not.toMatch(/loading|noise|predicting/);
  expect(stdout).not.toContain('A short state');
});

// The regression is silent upstream truncation: a long option, question or
// premise must never reach predict as if it were the complete user input.
it.skipIf(!python)('refuses every truncation boundary before inference, and only the question that does not fit', () => {
  const { replies, stderr } = serve([
    request('premise', { premise: 's'.repeat(100) }),
    request('question', { questions: [question('decision', { instructions: 'q'.repeat(50) })] }),
    request('option', { questions: [question('decision', { options: ['x'.repeat(49), 'two'] })] }),
    // Each option is short, but together they leave the question under 16 tokens,
    // where upstream shortens every option.
    request('crowded', { questions: [question('decision', { options: ['a'.repeat(11), 'b'.repeat(11), 'c'] })] }),
    request('roomy', { questions: [question('decision', { options: ['a'.repeat(10), 'b'.repeat(10)] })] }),
    request('mixed', { questions: [question('fits'), question('wordy', { instructions: 'q'.repeat(50) })] }),
  ]);
  expect(replies.slice(1)).toEqual([
    { id: 'premise', answers: { decision: tooLong } },
    { id: 'question', answers: { decision: tooLong } },
    { id: 'option', answers: { decision: tooLong } },
    { id: 'crowded', answers: { decision: tooLong } },
    { id: 'roomy', answers: { decision: { type: 'choice', choice: 'a'.repeat(10) } } },
    { id: 'mixed', answers: { wordy: tooLong, fits: { type: 'choice', choice: 'one' } } },
  ]);
  // Only the two fitting questions reached the model.
  expect(stderr.match(/predicting \S+/g)).toEqual(['predicting decision', 'predicting fits']);
});

it.skipIf(!python)('answers a bad line with a code, never exception text, and keeps serving', () => {
  const { replies, stdout, status } = serve([
    '{not json',
    '[1, 2]',
    { id: 'no-questions', premise: 'A short state', questions: [] },
    { id: 'blank-premise', premise: '   ', questions: [question('decision')] },
    request('one-option', { questions: [question('decision', { options: ['one'] })] }),
    request('same-options', { questions: [question('decision', { options: ['one', 'one'] })] }),
    request('same-ids', { questions: [question('decision'), question('decision')] }),
    { premise: 'A short state', questions: [question('decision')] },
    request('failed', { premise: 'explode privately' }),
    request('after'),
  ]);
  const invalid = id => ({ id, code: 'laya-request-invalid' });
  expect(status).toBe(0);
  expect(replies.slice(1)).toEqual([
    invalid(null), invalid(null), invalid('no-questions'), invalid('blank-premise'), invalid('one-option'),
    invalid('same-options'), invalid('same-ids'), invalid(null),
    { id: 'failed', code: 'laya-scoring-failed' },
    { id: 'after', answers: { decision: { type: 'choice', choice: 'one' } } },
  ]);
  expect(stdout).not.toContain('explode');
});

it.skipIf(!python)('refuses a missing model directory before load can read it as a Hub repository', () => {
  const { status, replies } = serve([request('1')], `${script}.missing`);
  expect(status).not.toBe(0);
  expect(replies).toEqual([]);
});

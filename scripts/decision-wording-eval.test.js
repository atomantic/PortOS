/**
 * The wording evaluation command with a doubled engine: its arguments, what it
 * prints, when it exits 1, and that it always stops the engine it opened.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { main, parseArgs } from './decision-wording-eval.js';
import { planWordingCases } from '../server/lib/decisionWordingEval.js';

const shipped = JSON.parse(readFileSync(new URL('../server/test/fixtures/decision-wording-eval.json', import.meta.url), 'utf8'));
const plans = planWordingCases(shipped);
const byPremise = new Map(plans.map((plan) => [plan.premise, plan]));
const count = (id) => (shipped.decisions[id] ?? shipped.templates[id]).length;

// The labelled option wins clearly. Where no option can be right, nothing separates them.
const rightAnswer = (plan) => (plan.values.includes(plan.expected) ? { winner: plan.values.indexOf(plan.expected), margin: 0.9 } : { winner: 0, margin: 0.01 });

/** An engine whose answer for each fixture comes from `pick(plan)`: the winning index and its margin, or a failure code. */
function doubledEngine(pick = rightAnswer) {
  const stop = vi.fn(async () => {});
  const score = vi.fn(async ({ premise }) => {
    const plan = byPremise.get(premise);
    const { winner, margin, code } = pick(plan);
    if (code) return { ok: false, code };
    const rest = (1 - margin) / (plan.values.length + 1);
    return { ok: true, probabilities: plan.values.map((_value, index) => (index === winner ? rest + margin : rest)) };
  });
  const open = vi.fn(async () => ({ ok: true, model: { id: 'double', name: 'Doubled engine', revision: '0123456789abcdef' }, score, stop }));
  return { open, score, stop };
}

async function run(argv, engine = doubledEngine(), overrides = {}) {
  const out = [];
  const err = [];
  const code = await main(argv, { open: engine.open, fixtures: shipped, out: (line) => out.push(line), err: (line) => err.push(line), ...overrides });
  return { code, out: out.join('\n'), err: err.join('\n'), engine };
}

describe('arguments', () => {
  it('reads the engine, the output form, the decision filter and the runtime options', () => {
    expect(parseArgs(['--engine', 'laya-mlx'])).toEqual({ engine: 'laya-mlx', json: false, only: [], installRoot: null, jevModelDir: null, help: false });
    expect(parseArgs(['--json', '--engine', 'jev', '--decision', 'scope-adherence', '--decision', 'ad-hoc-choice', '--install-root', '/srv/portos', '--jev-model-dir', '/models/candidate']))
      .toEqual({ engine: 'jev', json: true, only: ['scope-adherence', 'ad-hoc-choice'], installRoot: '/srv/portos', jevModelDir: '/models/candidate', help: false });
  });

  it.each([
    [[], '--engine must be one of: jev, laya-mlx'],
    [['--engine', 'gpt'], '--engine must be one of: jev, laya-mlx'],
    [['--engine'], '--engine needs a value'],
    [['--engine', '--json'], '--engine needs a value'],
    [['--engine', 'jev', '--fast'], 'Unknown argument: --fast'],
    [['--engine', 'jev', '--decision', 'not-a-decision'], 'Unknown decision: not-a-decision'],
    [['--engine', 'laya-mlx', '--jev-model-dir', '/models/candidate'], '--jev-model-dir applies to --engine jev only'],
  ])('refuses %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });

  it('exits 1 with the reason and the usage line, and opens no engine', async () => {
    const { code, err, engine } = await run(['--engine', 'gpt']);
    expect(code).toBe(1);
    expect(err).toContain('❌ --engine must be one of: jev, laya-mlx');
    expect(err).toContain('Usage: node scripts/decision-wording-eval.js --engine jev|laya-mlx');
    expect(engine.open).not.toHaveBeenCalled();
  });

  it('prints the usage line for --help and exits 0', async () => {
    const { code, out, engine } = await run(['--help']);
    expect(code).toBe(0);
    expect(out).toMatch(/^Usage: /);
    expect(engine.open).not.toHaveBeenCalled();
  });
});

describe('a run', () => {
  it('scores every fixture once on the named engine, prints the table and stops the engine', async () => {
    const { code, out, err, engine } = await run(['--engine', 'jev']);
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(engine.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: 'jev', installRoot: null, jevModelDir: null }));
    expect(engine.score).toHaveBeenCalledTimes(plans.length);
    expect(engine.stop).toHaveBeenCalledOnce();
    expect(out).toContain(`🧮 Scoring ${plans.length} fixtures on jev (Doubled engine, revision 01234567)`);
    const triage = count('message-triage');
    expect(out).toContain(`| \`message-triage\` | accurate | ${triage} | ${triage}/${triage} | ${triage} | 0 | 0 | 0 |`);
    expect(out).toContain('| `reply-option-choice` | fast |');
    // A none-fits case of the ad-hoc template has no right option: it leaves the winner count and can only abstain.
    const fits = shipped.templates['ad-hoc-choice'].filter((testCase) => testCase.expected !== null).length;
    expect(out).toContain(`| \`ad-hoc-choice\` | per request | ${count('ad-hoc-choice')} | ${fits}/${fits} | ${fits} | 0 | 0 | ${count('ad-hoc-choice') - fits} |`);
    expect(out).not.toContain('Decided wrong:');
  });

  it('holds Laya-MLX to its own floor: an answer Jev decides is an abstention there', async () => {
    const narrow = () => doubledEngine((plan) => ({ winner: Math.max(plan.values.indexOf(plan.expected), 0), margin: 0.45 }));
    const jev = await run(['--engine', 'jev', '--decision', 'message-priority'], narrow());
    const laya = await run(['--engine', 'laya-mlx', '--decision', 'message-priority'], narrow());
    const all = count('message-priority');
    expect(jev.out).toContain(`| \`message-priority\` | accurate | ${all} | ${all}/${all} | ${all} | 0 | 0 | 0 |`);
    expect(laya.out).toContain(`| \`message-priority\` | accurate | ${all} | ${all}/${all} | 0 | 0 | 0 | ${all} |`);
  });

  it('scores only the named decisions', async () => {
    const { out, engine } = await run(['--engine', 'laya-mlx', '--decision', 'scope-adherence']);
    expect(engine.score).toHaveBeenCalledTimes(count('scope-adherence'));
    expect(out).toContain('| `scope-adherence` |');
    expect(out).not.toContain('message-triage');
  });

  it('never prints a premise, in either output form', async () => {
    const wrong = () => doubledEngine((plan) => ({ winner: plan.values.indexOf(plan.expected) === 0 ? 1 : 0, margin: 0.95 }));
    for (const argv of [['--engine', 'jev'], ['--engine', 'jev', '--json']]) {
      const { out, err } = await run(argv, wrong());
      for (const plan of plans) {
        expect(out).not.toContain(plan.premise);
        expect(out).not.toContain(JSON.stringify(plan.premise).slice(1, -1));
        expect(err).not.toContain(plan.premise);
      }
    }
  });

  it('prints one JSON report and nothing else with --json', async () => {
    const { code, out } = await run(['--engine', 'laya-mlx', '--json', '--decision', 'memory-worth-extracting'],
      doubledEngine((plan) => ({ winner: plan.values.indexOf('skip'), margin: 0.9 })));
    expect(code).toBe(0);
    const all = count('memory-worth-extracting');
    const skips = shipped.decisions['memory-worth-extracting'].filter((testCase) => testCase.expected === 'skip').length;
    const report = JSON.parse(out);
    expect(report).toMatchObject({
      kind: 'portos-decision-wording-eval', reportVersion: 1, engine: 'laya-mlx', engineFloor: 0.5, model: { id: 'double' },
      totals: { cases: all, winnerRight: skips, winnerOf: all, decidedRight: skips, decidedWrong: all - skips, decidedWrongGuarded: all - skips, abstained: 0, notScored: 0 },
    });
    expect(report.decisions).toHaveLength(1);
    expect(report.wrong[0]).toMatchObject({ id: 'memory-worth-extracting', expected: 'extract', decided: 'skip', guarded: true });
  });
});

describe('exit 1', () => {
  it('when the engine is not installed or not ready, with the engine\'s line and nothing scored', async () => {
    const open = vi.fn(async () => ({ ok: false, line: 'Laya-MLX is not installed or not ready. Install or repair it on Models > Decision Classifiers, then run this again.' }));
    const { code, out, err } = await run(['--engine', 'laya-mlx'], { open });
    expect(code).toBe(1);
    expect(err).toBe('❌ Laya-MLX is not installed or not ready. Install or repair it on Models > Decision Classifiers, then run this again.');
    expect(out).toBe('');
  });

  it('when a fixture could not be scored, after printing the incomplete table', async () => {
    const { code, out, err, engine } = await run(['--engine', 'laya-mlx', '--decision', 'scope-adherence'],
      doubledEngine((plan) => (plan.index === 2 ? { code: 'laya-context-too-long' } : { winner: plan.values.indexOf(plan.expected), margin: 0.9 })));
    expect(code).toBe(1);
    expect(out).toContain('- `scope-adherence` #2: laya-context-too-long');
    expect(err).toBe(`❌ 1 of ${count('scope-adherence')} fixtures were not scored. The table is incomplete.`);
    expect(engine.stop).toHaveBeenCalledOnce();
  });

  it('when the fixture set fails its coverage rules, before any engine is opened', async () => {
    const fixtures = structuredClone(shipped);
    delete fixtures.templates['reply-option-choice'];
    const { code, err, engine } = await run(['--engine', 'jev'], doubledEngine(), { fixtures });
    expect(code).toBe(1);
    expect(err).toContain('❌ reply-option-choice: a fast template with no fixtures.');
    expect(err).toContain('Nothing was scored.');
    expect(engine.open).not.toHaveBeenCalled();
  });

  it('stops the engine when scoring throws', async () => {
    const engine = doubledEngine();
    engine.score.mockRejectedValueOnce(new Error('socket closed'));
    await expect(run(['--engine', 'jev'], engine)).rejects.toThrow('socket closed');
    expect(engine.stop).toHaveBeenCalledOnce();
  });
});

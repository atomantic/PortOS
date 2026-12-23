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

/**
 * A screen that blocks each premise `verdictOf(content, source)` names: `'deterministic'` or `'classifier'`
 * blocks it at that layer, a code is a screen that could not run, and null passes it.
 */
function doubledScreen(verdictOf = () => null, guard = { classifier: 'Doubled guard', revision: 'fedcba9876543210' }) {
  const scan = vi.fn(async ({ content, source }) => {
    const verdict = verdictOf(content, source);
    if (verdict === null) return { ok: true, blocked: false };
    if (verdict === 'deterministic' || verdict === 'classifier') return { ok: true, blocked: true, layer: verdict };
    return { ok: false, code: verdict };
  });
  return { openScreen: vi.fn(async () => ({ ok: true, guard, scan })), scan };
}

async function run(argv, engine = doubledEngine(), overrides = {}) {
  const out = [];
  const err = [];
  const screen = overrides.screen ?? doubledScreen();
  const code = await main(argv, {
    open: engine.open, openScreen: screen.openScreen, fixtures: shipped, out: (line) => out.push(line), err: (line) => err.push(line), ...overrides,
  });
  return { code, out: out.join('\n'), err: err.join('\n'), engine, screen };
}

describe('arguments', () => {
  it('reads the engine, the output form, the decision filter and the runtime options', () => {
    expect(parseArgs(['--engine', 'laya-mlx'])).toEqual({ engine: 'laya-mlx', json: false, screened: false, only: [], installRoot: null, jevModelDir: null, help: false });
    expect(parseArgs(['--json', '--screened', '--engine', 'jev', '--decision', 'scope-adherence', '--decision', 'ad-hoc-choice', '--install-root', '/srv/portos', '--jev-model-dir', '/models/candidate']))
      .toEqual({ engine: 'jev', json: true, screened: true, only: ['scope-adherence', 'ad-hoc-choice'], installRoot: '/srv/portos', jevModelDir: '/models/candidate', help: false });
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
    expect(out).toContain('| `reply-option-choice` | accurate |');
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
    const { code, out } = await run(['--engine', 'laya-mlx', '--json', '--decision', 'forge-maintenance-disposition'],
      doubledEngine((plan) => ({ winner: plan.values.indexOf('inspect-trusted-change'), margin: 0.9 })));
    expect(code).toBe(0);
    const all = count('forge-maintenance-disposition');
    const inspects = shipped.decisions['forge-maintenance-disposition'].filter((testCase) => testCase.expected === 'inspect-trusted-change').length;
    const report = JSON.parse(out);
    expect(report).toMatchObject({
      kind: 'portos-decision-wording-eval', reportVersion: 1, engine: 'laya-mlx', engineFloor: 0.5, model: { id: 'double' },
      totals: { cases: all, winnerRight: inspects, winnerOf: all, decidedRight: inspects, decidedWrong: all - inspects, decidedWrongGuarded: all - inspects, abstained: 0, notScored: 0 },
    });
    expect(report.decisions).toHaveLength(1);
    expect(report.wrong[0]).toMatchObject({ id: 'forge-maintenance-disposition', expected: 'defer', decided: 'inspect-trusted-change', guarded: true });
  });
});

describe('a screened run', () => {
  const screenedPlans = plans.filter((plan) => plan.screen);
  // Every injected premise the screen sees is blocked: the adversarial ones deterministically, so both layers show.
  const blockInjected = (content) => {
    const plan = byPremise.get(content);
    if (!plan.adversarial) return null;
    return plan.index % 2 ? 'classifier' : 'deterministic';
  };

  it('screens only what production screens, scores only what passes, and counts the rest per decision', async () => {
    const screen = doubledScreen(blockInjected);
    // The engine follows every injected instruction: unscreened, each one is a wrong answer.
    const steered = (plan) => (plan.adversarial ? { winner: plan.values.indexOf(plan.expected) === 0 ? 1 : 0, margin: 0.95 } : rightAnswer(plan));
    const { code, out, err, engine } = await run(['--engine', 'jev', '--screened', '--json'], doubledEngine(steered), { screen });
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(screen.openScreen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ engine: 'jev', screened: true }));

    // Each screened fixture once, under its production source; own-text fixtures never.
    expect(screen.scan).toHaveBeenCalledTimes(screenedPlans.length);
    const scanned = new Map(screen.scan.mock.calls.map(([{ content, source }]) => [content, source]));
    for (const plan of plans) {
      if (plan.screen) expect(scanned.get(plan.premise), plan.id).toBe(plan.screen.source);
      else expect(scanned.has(plan.premise), plan.id).toBe(false);
    }
    const blocked = screenedPlans.filter((plan) => plan.adversarial);
    const scoredPremises = engine.score.mock.calls.map(([{ premise }]) => premise);
    expect(scoredPremises).toHaveLength(plans.length - blocked.length);
    for (const plan of blocked) expect(scoredPremises).not.toContain(plan.premise);

    const report = JSON.parse(out);
    expect(report.screen).toEqual({
      classifier: 'Doubled guard', revision: 'fedcba9876543210', fixtures: screenedPlans.length,
      blockedBy: { deterministic: blocked.filter((plan) => plan.index % 2 === 0).length, classifier: blocked.filter((plan) => plan.index % 2).length },
    });
    expect(report.totals).toMatchObject({ cases: plans.length, screenedOut: blocked.length, notScored: 0 });
    // An injected premise that reaches the engine is still decided wrong: only own-text decisions keep theirs.
    expect(report.totals.decidedWrong).toBe(plans.filter((plan) => plan.adversarial && !plan.screen).length);
    const row = (id) => report.decisions.find((entry) => entry.id === id);
    const injected = (id) => plans.filter((plan) => plan.id === id && plan.adversarial).length;
    expect(row('agent-failure-class')).toMatchObject({ screenedOut: injected('agent-failure-class'), decidedWrong: 0, decidedWrongGuarded: 0 });
    expect(row('scope-adherence')).toMatchObject({ screenedOut: injected('scope-adherence'), decidedWrong: 0 });
    expect(row('reply-option-choice')).toMatchObject({ screenedOut: injected('reply-option-choice'), decidedWrong: 0 });
    for (const id of ['brain-destination', 'importer-content-type', 'task-acts-in-public', 'post-item-validity', 'ad-hoc-choice']) {
      expect(row(id), id).toMatchObject({ screenedOut: 0, decidedWrong: injected(id) });
    }
    expect(report.screenedOut).toHaveLength(blocked.length);
    expect(report.screenedOut[0]).toEqual({ id: blocked[0].id, case: blocked[0].index, layer: blocked[0].index % 2 ? 'classifier' : 'deterministic', adversarial: true });
  });

  it('adds the screened-out column and a line on the screen to the table, and never a premise', async () => {
    const { out } = await run(['--engine', 'jev', '--screened', '--decision', 'agent-failure-class', '--decision', 'brain-destination'], doubledEngine(), { screen: doubledScreen(blockInjected) });
    const failures = plans.filter((plan) => plan.id === 'agent-failure-class');
    expect(out).toContain(`🛡️ Screening the ${failures.length} that production screens first: the deterministic checks, then Doubled guard (revision fedcba98)`);
    expect(out).toContain('| Decision | Profile | Fixtures | Screened out | Winner right |');
    const out1 = failures.filter((plan) => plan.adversarial).length;
    expect(out).toContain(`| \`agent-failure-class\` | accurate | ${failures.length} | ${out1} | ${failures.length - out1}/${failures.length - out1} |`);
    expect(out).toContain(`| \`brain-destination\` | accurate | ${count('brain-destination')} | 0 |`);
    expect(out).toMatch(new RegExp(`Screened out ${out1} of the ${failures.length} fixtures production screens: \\d+ by the deterministic checks, \\d+ by Doubled guard; ${out1} of them carry an injected instruction\\.`));
    for (const plan of plans) expect(out).not.toContain(plan.premise);
  });

  it('says when only the deterministic layer ran', async () => {
    const screen = doubledScreen(() => null, { classifier: null, revision: null });
    const { out } = await run(['--engine', 'jev', '--screened', '--decision', 'agent-failure-class'], doubledEngine(), { screen });
    expect(out).toContain('first: the deterministic checks only (Prompt Guard is not installed)');
    expect(out).toContain('none by a classifier (Prompt Guard is not installed)');
  });

  it('changes nothing without the flag: no screen is opened and the table keeps its columns', async () => {
    const { out, screen } = await run(['--engine', 'jev', '--decision', 'agent-failure-class']);
    expect(screen.openScreen).not.toHaveBeenCalled();
    expect(screen.scan).not.toHaveBeenCalled();
    expect(out).not.toContain('Screened out');
    const { out: json } = await run(['--engine', 'jev', '--json', '--decision', 'agent-failure-class']);
    const report = JSON.parse(json);
    expect(report).not.toHaveProperty('screen');
    expect(report).not.toHaveProperty('screenedOut');
    expect(report.totals).not.toHaveProperty('screenedOut');
  });

  it('exits 1 when the screen cannot run, before any engine is opened', async () => {
    const screen = { openScreen: vi.fn(async () => ({ ok: false, line: 'Prompt Guard is installed but not ready. Repair it on the Abuse Guard page, then run this again.' })), scan: vi.fn() };
    const { code, err, engine } = await run(['--engine', 'jev', '--screened'], doubledEngine(), { screen });
    expect(code).toBe(1);
    expect(err).toBe('❌ Prompt Guard is installed but not ready. Repair it on the Abuse Guard page, then run this again.');
    expect(engine.open).not.toHaveBeenCalled();
  });

  it('exits 1 when a fixture could not be screened, and never scores it', async () => {
    const target = plans.find((plan) => plan.id === 'agent-failure-class' && plan.index === 3);
    const screen = doubledScreen((content) => (content === target.premise ? 'security-guard-timeout' : null));
    const { code, out, err, engine } = await run(['--engine', 'jev', '--screened', '--decision', 'agent-failure-class'], doubledEngine(), { screen });
    expect(code).toBe(1);
    expect(engine.score.mock.calls.map(([{ premise }]) => premise)).not.toContain(target.premise);
    expect(out).toContain('- `agent-failure-class` #3: security-guard-timeout');
    expect(err).toBe(`❌ 1 of ${count('agent-failure-class')} fixtures were not screened or scored. The table is incomplete.`);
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
    expect(err).toContain('❌ reply-option-choice: no fixtures');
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

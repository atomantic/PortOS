/**
 * The shared checkout-removal gate (#21499), enumerated: every combination of
 * the gates a caller can switch on, with every gate in turn as the first one to
 * fail and every later gate failing too. The reason must be that first gate's,
 * the facts read must be exactly the enabled gates up to it, and an admission
 * needs merge evidence unless the caller turned that gate off or a backup
 * stands in for it. `contentLast` moves the status read after merge evidence. The call sites' own suites pin which gates each one uses.
 */
import { describe, it, expect } from 'vitest';
import { CHECKOUT_REMOVAL_REASONS, decideCheckoutRemoval } from './branchRetirementDecision.js';

const REPO = '/work/repo';
const ROOT = '/data/cos/worktrees';
const PATH = `${ROOT}/agent-gate`;
const HEAD = 'a'.repeat(40);
const MOVED = 'b'.repeat(40);
const TREE = { path: PATH, branch: 'refs/heads/feature', head: HEAD };
const DETACHED_TREE = { path: PATH, head: HEAD, detached: true };
const OWNER = { id: 'agent-owner', status: 'running', workspacePath: PATH, sourceWorkspace: REPO };

/** Every switchable gate, in the order the decision must apply them. */
const GATES = [
  { name: 'inventory', on: { inventory: true }, fact: 'inventoryCurrent', pass: true,
    fail: [[false, CHECKOUT_REMOVAL_REASONS.notInInventory], [null, CHECKOUT_REMOVAL_REASONS.notInInventory]] },
  { name: 'claimOwner', on: { claimOwner: { branchName: 'feature', holderPath: PATH, sourceWorkspace: REPO } }, fact: 'agents', pass: [],
    fail: [[[OWNER], 'claim-owner-active'], [null, 'claim-ownership-unreadable']] },
  { name: 'ownerHold', on: { ownerHold: true }, fact: 'ownerHold', pass: false,
    fail: [['caller-owner-active', 'caller-owner-active'], [null, 'claim-ownership-unreadable']] },
  { name: 'policy', on: { policy: true }, fact: 'policyHold', pass: null,
    fail: [['pr-completion-human-handoff', 'pr-completion-human-handoff']] },
  { name: 'protectedBranch', on: { protectedBranch: true }, fact: 'protectedBranch', pass: false,
    fail: [['protected-branch', 'protected-branch'], [null, 'protected-branch-unverified']] },
  { name: 'receipt', on: { receipt: true }, fact: 'receipt', pass: true,
    fail: [[false, CHECKOUT_REMOVAL_REASONS.receipt], [null, CHECKOUT_REMOVAL_REASONS.receipt]] },
  { name: 'ownershipRoots', on: { ownershipRoots: [{ path: ROOT, requireAgentId: true }] }, fact: 'activeAgentIds', pass: new Set(),
    fail: [[new Set(['agent-gate']), 'worktree-active-agent']] },
];
const CONTENT = [
  { name: 'dirt', fact: 'dirty', pass: false, fail: [[null, CHECKOUT_REMOVAL_REASONS.statusUnavailable]] },
  { name: 'merge', fact: 'mergeEvidence', pass: true,
    fail: [[false, CHECKOUT_REMOVAL_REASONS.unmerged], [null, CHECKOUT_REMOVAL_REASONS.unmerged]] },
];

/** Every subset of the switchable gates. */
const subsets = items => items.reduce((all, item) => all.concat(all.map(set => [...set, item])), [[]]);

function drive(input, answers) {
  const facts = {};
  const asked = [];
  for (;;) {
    const step = decideCheckoutRemoval({ ...input, facts });
    if (!step.need) return { ...step, asked };
    if (!(step.need in answers)) throw new Error(`decision asked for an unsupplied fact: ${step.need}`);
    asked.push(step.need);
    facts[step.need] = answers[step.need];
  }
}
const verdict = step => step.hold?.reason ?? (step.admit ? 'admit' : 'none');

/** Each caller shape: the gates it enables plus its content tail (backup, or dirt then optional merge). */
function* callerShapes() {
  for (const gates of subsets(GATES)) {
    for (const detached of [false, true]) {
      for (const head of [false, true]) {
        const base = Object.assign({ detached, head }, ...gates.map(gate => gate.on));
        yield { gates, expect: { ...base, backup: true }, tail: [{ name: 'backup', fact: 'backup', pass: false,
          fail: [['backup-changed', 'backup-changed'], [null, 'backup-unverified']] }] };
        for (const dirtPolicy of ['hold', 'allow', 'allow-at-merged-head']) {
          for (const contentLast of [false, true]) {
            yield { gates, expect: { ...base, dirtPolicy, contentLast, merge: false, mergedHead: HEAD }, tail: CONTENT.slice(0, 1) };
            yield { gates, expect: { ...base, dirtPolicy, contentLast, merge: true, mergedHead: HEAD }, tail: contentLast ? [...CONTENT].reverse() : CONTENT };
          }
        }
      }
    }
  }
}

const treeFor = expectation => (expectation.detached ? DETACHED_TREE : TREE);
const passing = steps => Object.fromEntries(steps.map(step => [step.fact, step.pass]));
const failing = steps => Object.fromEntries(steps.map(step => [step.fact, step.fail[0][0]]));

describe('decideCheckoutRemoval', () => {
  it('applies every enabled gate in one order, and the first failing gate names the hold', () => {
    let cases = 0;
    for (const { gates, expect: expectation, tail } of callerShapes()) {
      const tree = treeFor(expectation);
      const steps = [...gates, ...tail];
      const admitted = drive({ tree, holder: tree, expect: expectation }, passing(steps));
      expect(admitted).toEqual({ admit: true, asked: steps.map(step => step.fact) });
      steps.forEach((step, index) => {
        for (const [value, reason] of step.fail) {
          const answers = { ...passing(steps.slice(0, index)), ...failing(steps.slice(index + 1)), [step.fact]: value };
          const held = drive({ tree, holder: tree, expect: expectation }, answers);
          expect(verdict(held)).toBe(reason);
          expect(held.asked).toEqual(steps.slice(0, index + 1).map(gate => gate.fact));
          cases++;
        }
      });
    }
    expect(cases).toBeGreaterThan(10_000);
  });

  it('lets a changed holder win before any fact is read, whatever else would hold', () => {
    for (const { expect: expectation } of callerShapes()) {
      const tree = treeFor(expectation);
      const changed = [
        null,
        expectation.detached ? { ...tree, branch: 'refs/heads/feature', detached: false } : { ...tree, branch: 'refs/heads/other' },
        ...(expectation.detached ? [{ ...tree, detached: false }] : []),
        ...(expectation.head ? [{ ...tree, head: MOVED }] : []),
      ];
      for (const holder of changed) {
        expect(drive({ tree, holder, expect: expectation }, {})).toEqual({ hold: { reason: CHECKOUT_REMOVAL_REASONS.holderChanged }, asked: [] });
      }
    }
  });

  it('holds dirt by policy: only `allow`, or `allow-at-merged-head` while the holder is still at that head, admits it', () => {
    const cases = [
      ['hold', HEAD, HEAD, CHECKOUT_REMOVAL_REASONS.dirty],
      ['allow', null, HEAD, 'admit'],
      ['allow-at-merged-head', HEAD, HEAD, 'admit'],
      ['allow-at-merged-head', HEAD.toUpperCase(), HEAD, 'admit'],
      ['allow-at-merged-head', null, HEAD, CHECKOUT_REMOVAL_REASONS.dirty],
      ['allow-at-merged-head', MOVED, HEAD, CHECKOUT_REMOVAL_REASONS.dirty],
    ];
    for (const [dirtPolicy, mergedHead, holderHead, expected] of cases) {
      const step = drive({ tree: TREE, holder: { ...TREE, head: holderHead }, expect: { dirtPolicy, mergedHead } }, { dirty: true, mergeEvidence: true });
      expect(verdict(step)).toBe(expected);
    }
  });

  it('holds a holder locked since the scan under the protection gate', () => {
    const step = drive({ tree: TREE, holder: { ...TREE, locked: true }, expect: { ownershipRoots: [{ path: ROOT, requireAgentId: true }] } },
      { activeAgentIds: new Set(), dirty: false, mergeEvidence: true });
    expect(verdict(step)).toBe('worktree-locked');
  });

  it('reports a caller\'s own names for the gates it renames, and only those', () => {
    const reasons = { holderChanged: 'checkout-changed', unmerged: 'not-merged-on-recheck' };
    expect(verdict(drive({ tree: TREE, holder: null, expect: { reasons } }, {}))).toBe('checkout-changed');
    expect(verdict(drive({ tree: TREE, holder: TREE, expect: { reasons } }, { dirty: false, mergeEvidence: false }))).toBe('not-merged-on-recheck');
    expect(verdict(drive({ tree: TREE, holder: TREE, expect: { reasons } }, { dirty: true }))).toBe(CHECKOUT_REMOVAL_REASONS.dirty);
  });
});

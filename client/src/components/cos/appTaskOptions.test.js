// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { resolveAppTaskDelivery } from '../../../../server/lib/cos/appTaskDelivery.js';
import { PRIVATE_SECURITY_DELIVERY, PRIVATE_SECURITY_TASK_TYPE } from '../../../../server/lib/privateSecurityPolicy.js';
import { appTaskOptions, readOnlyManagedNote, toggleAppFileIssues, toggleAppTaskOption } from './appTaskOptions';

const CHOICES = [undefined, null, true, false];
const pairs = (a, b) => CHOICES.flatMap((first) => CHOICES.map((second) => ({ [a]: first, [b]: second })));
const APPS = pairs('defaultUseWorktree', 'defaultOpenPR').map((app) => ({ id: 'app-1', ...app }));

describe('per-app worktree and PR', () => {
  // What the generator puts on the dispatched task: it drops every value that is not a
  // boolean, lays the app's choices over the schedule's, then applies the shared rule.
  const chosen = (metadata) => Object.fromEntries(Object.entries(metadata || {}).filter(([, value]) => typeof value === 'boolean'));
  const dispatched = (schedule, own, app) => {
    const { useWorktree, openPR } = resolveAppTaskDelivery({ ...chosen(schedule), ...chosen(own) }, app);
    return { useWorktree: useWorktree === true, openPR: openPR === true };
  };
  const shown = (schedule, own, app) => {
    const { useWorktree, openPR } = appTaskOptions({ taskMetadata: schedule }, own, app);
    return { useWorktree: useWorktree.on, openPR: openPR.on };
  };

  it('shows what the server dispatches, and one click reverses exactly that, for every combination', () => {
    for (const schedule of pairs('useWorktree', 'openPR')) for (const own of pairs('useWorktree', 'openPR')) for (const app of APPS) {
      const label = JSON.stringify({ schedule, own, app });
      const before = dispatched(schedule, own, app);
      expect(shown(schedule, own, app), label).toEqual(before);
      for (const field of ['useWorktree', 'openPR']) {
        const next = toggleAppTaskOption({ taskMetadata: schedule }, own, app, field);
        expect(dispatched(schedule, next, app)[field], `${field} ${label}`).toBe(!before[field]);
      }
    }
  });

  const bothOn = { defaultUseWorktree: true, defaultOpenPR: true };

  it('names the app default, and stores an explicit off that a second click removes', () => {
    const config = { taskMetadata: { useWorktree: null, openPR: null } };
    const options = appTaskOptions(config, null, bothOn);
    expect([options.useWorktree.state, options.openPR.state]).toEqual(['on (app default)', 'on (app default)']);
    const off = toggleAppTaskOption(config, null, bothOn, 'useWorktree');
    expect(off).toEqual({ useWorktree: false });
    expect(appTaskOptions(config, off, bothOn).openPR.state).toBe('off (app override)');
    expect(toggleAppTaskOption(config, off, bothOn, 'useWorktree')).toBeNull();
  });

  it('names the schedule when it decides, and leaves the app\'s other overrides alone', () => {
    const config = { taskMetadata: { useWorktree: true, openPR: true, swarmCount: 3 } };
    expect(appTaskOptions(config, null, bothOn).openPR.state).toBe('on (inherited from schedule)');
    expect(toggleAppTaskOption(config, { swarmCount: 3, fileIssues: false }, {}, 'openPR'))
      .toEqual({ swarmCount: 3, fileIssues: false, openPR: false });
  });

  it('shows the modes the server forces: no code while filing issues, a worktree for a structural audit', () => {
    const audit = { fileIssuesCapable: true, doWorkRequiresWorktree: true, taskMetadata: { fileIssues: true } };
    expect(appTaskOptions(audit, null, bothOn)).toMatchObject({ useWorktree: { on: false, managed: true }, openPR: { on: false, managed: true } });
    expect(appTaskOptions(audit, { fileIssues: false, useWorktree: false }, {})).toMatchObject({ useWorktree: { on: true, managed: true } });
  });

  it('ignores an override of an option the task manages, as the server does', () => {
    const claim = { managedAgentOptions: ['useWorktree', 'openPR'], taskMetadata: { useWorktree: false, openPR: false } };
    expect(appTaskOptions(claim, { useWorktree: true, openPR: true }, bothOn)).toMatchObject({ useWorktree: { on: false }, openPR: { on: false } });
  });
});

describe('the private security assessment', () => {
  // The server's managed list for this type, built from the policy the same way the registry does.
  const managed = Object.keys(PRIVATE_SECURITY_DELIVERY).filter((field) => field !== 'executionProfile');
  const config = { managedAgentOptions: managed, taskMetadata: { ...PRIVATE_SECURITY_DELIVERY } };
  const stored = { useWorktree: true, openPR: true, simplify: true, fileIssues: true };

  it('shows the policy delivery, fixed, over any stored override or app default', () => {
    for (const own of [null, stored, { useWorktree: false }, ...pairs('useWorktree', 'openPR')]) for (const app of APPS) {
      const options = appTaskOptions(config, own, app);
      for (const field of ['useWorktree', 'openPR', 'simplify', 'fileIssues']) {
        expect(options[field], `${field} ${JSON.stringify({ own, app })}`).toMatchObject({ on: PRIVATE_SECURITY_DELIVERY[field], managed: true, state: 'managed by task' });
      }
      expect(readOnlyManagedNote(config, options)).toBe('This task only reads the app, so File issues only, Worktree, Open PR and Run /simplify are always off.');
    }
  });

  it('matches what the server stamps at dispatch, for every schedule the task can carry', () => {
    const { useWorktree, openPR } = appTaskOptions(config, stored, APPS[0]);
    expect({ useWorktree: useWorktree.on, openPR: openPR.on }).toEqual({ useWorktree: false, openPR: false });
    expect(PRIVATE_SECURITY_TASK_TYPE).toBe('private-security-assessment');
  });

  it('names no reason for a task that fixes switches without being read-only', () => {
    const claim = { managedAgentOptions: ['useWorktree', 'openPR', 'claimFlow'], taskMetadata: { useWorktree: false, openPR: false } };
    expect(readOnlyManagedNote(claim, appTaskOptions(claim, null, APPS[0]))).toBeNull();
  });
});

describe('toggleAppFileIssues', () => {
  const fixes = { fileIssuesCapable: true, taskMetadata: { fileIssues: false, useWorktree: true, openPR: true } };
  const files = { fileIssuesCapable: true, defaultFileIssues: true, taskMetadata: { useWorktree: false, openPR: false } };

  it('returns to the starting override after on and off, keeping the app\'s other choices', () => {
    for (const start of [null, { auditDepth: 'deep' }]) {
      const on = toggleAppFileIssues(fixes, start);
      expect(on).toEqual({ ...start, fileIssues: true, useWorktree: false, openPR: false, simplify: false });
      expect(toggleAppFileIssues(fixes, on)).toEqual(start);
    }
  });

  it('stores only the mode when the schedule itself files issues', () => {
    const off = toggleAppFileIssues(files, null);
    expect(off).toEqual({ fileIssues: false });
    expect(toggleAppFileIssues(files, off)).toBeNull();
  });
});

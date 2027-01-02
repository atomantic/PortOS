import { describe, it, expect } from 'vitest';
import {
  summarizeCheckout,
  matchesCheckoutFilter,
  matchesCheckoutQuery,
  sortCheckouts,
} from './gitCheckoutState.js';

const baseCheckout = (overrides = {}) => ({
  appId: 'app-a',
  appName: 'Alpha',
  repoPath: '/repos/alpha',
  reason: 'ok',
  isRepo: true,
  gitInfo: {
    isRepo: true,
    branch: 'main',
    baseBranch: 'main',
    status: { clean: true, files: [] },
    originComparison: { ahead: 0, behind: 0 },
    pendingOperations: [],
    ...(overrides.gitInfo || {}),
  },
  branches: overrides.branches ?? [{ name: 'main', current: true, tracking: 'origin/main', ahead: 0, behind: 0 }],
  branchesError: overrides.branchesError ?? null,
  repositorySources: overrides.repositorySources ?? {
    kind: 'managed-app',
    updateAvailable: false,
    updatePullsAll: true,
    sources: [{
      id: 'primary',
      present: true,
      remoteFresh: true,
      clean: true,
      branch: 'main',
      shortHead: 'abc1234',
      origin: { hasOrigin: true, isFork: false, isUpstream: true, fullName: 'owner/alpha' },
      localVsOrigin: { ahead: 0, behind: 0, state: 'current' },
    }],
  },
  repositorySourcesError: overrides.repositorySourcesError ?? null,
});

describe('gitCheckoutState', () => {
  it('classifies clean synced default checkouts as clean current', () => {
    const summary = summarizeCheckout(baseCheckout());
    expect(summary.isCleanCurrent).toBe(true);
    expect(summary.needsAttention).toBe(false);
    expect(summary.badgeLabel).toBe('Current');
    expect(summary.badgeTone).toBe('success');
    expect(matchesCheckoutFilter(summary, 'clean')).toBe(true);
    expect(matchesCheckoutFilter(summary, 'attention')).toBe(false);
  });

  it('flags pending operations, dirty trees, updates, and ahead commits', () => {
    const rebase = summarizeCheckout(baseCheckout({ gitInfo: { pendingOperations: ['rebase'] } }));
    expect(rebase.badgeLabel).toBe('Rebase in progress');
    expect(rebase.badgeTone).toBe('error');
    expect(rebase.needsAttention).toBe(true);

    const dirty = summarizeCheckout(baseCheckout({
      gitInfo: { status: { clean: false, files: [{ path: 'a.js', status: 'modified' }] } },
    }));
    expect(dirty.isDirty).toBe(true);
    expect(dirty.badgeLabel).toBe('Local changes');
    expect(matchesCheckoutFilter(dirty, 'dirty')).toBe(true);

    const behind = summarizeCheckout(baseCheckout({
      repositorySources: {
        kind: 'managed-app',
        updateAvailable: true,
        updatePullsAll: true,
        sources: [{
          id: 'primary',
          present: true,
          remoteFresh: true,
          clean: true,
          origin: { hasOrigin: true, isFork: false, isUpstream: true, fullName: 'owner/alpha' },
          localVsOrigin: { ahead: 0, behind: 3, state: 'behind' },
        }],
      },
    }));
    expect(behind.hasUpdate).toBe(true);
    expect(matchesCheckoutFilter(behind, 'updates')).toBe(true);

    const ahead = summarizeCheckout(baseCheckout({
      gitInfo: { originComparison: { ahead: 2, behind: 0 } },
    }));
    expect(ahead.isAhead).toBe(true);
    expect(matchesCheckoutFilter(ahead, 'ahead')).toBe(true);
  });

  it('matches queries across app name, branch, repo name, and status label', () => {
    const data = baseCheckout({ gitInfo: { branch: 'feat/nav' } });
    const summary = summarizeCheckout(data);
    const app = { id: 'app-a', name: 'Alpha' };
    expect(matchesCheckoutQuery(app, data, summary, 'alpha')).toBe(true);
    expect(matchesCheckoutQuery(app, data, summary, 'feat/nav')).toBe(true);
    expect(matchesCheckoutQuery(app, data, summary, 'owner/alpha')).toBe(true);
    expect(matchesCheckoutQuery(app, data, summary, 'nonexistent')).toBe(false);
  });

  it('sorts by attention severity then name, or alphabetically', () => {
    const clean = { app: { name: 'Alpha' }, summary: summarizeCheckout(baseCheckout()) };
    const dirty = {
      app: { name: 'Zulu' },
      summary: summarizeCheckout(baseCheckout({
        gitInfo: { status: { clean: false, files: [{ path: 'x.js', status: 'modified' }] } },
      })),
    };
    const diverged = {
      app: { name: 'Middle' },
      summary: summarizeCheckout(baseCheckout({
        repositorySources: {
          kind: 'managed-app',
          updateAvailable: false,
          updatePullsAll: true,
          sources: [{
            id: 'primary',
            present: true,
            remoteFresh: true,
            clean: true,
            origin: { hasOrigin: true, isFork: false, isUpstream: true },
            localVsOrigin: { ahead: 1, behind: 2, state: 'diverged' },
          }],
        },
      })),
    };

    expect(sortCheckouts([clean, dirty, diverged], 'attention').map((item) => item.app.name)).toEqual([
      'Middle', 'Zulu', 'Alpha',
    ]);
    expect(sortCheckouts([clean, dirty, diverged], 'name').map((item) => item.app.name)).toEqual([
      'Alpha', 'Middle', 'Zulu',
    ]);
  });
});

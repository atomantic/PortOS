// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  FIRST_RUN_HIDE_SETTING,
  FIRST_RUN_MISSIONS,
  FIRST_RUN_PATH,
  FIRST_RUN_QUERY_PARAM,
  OPTIONAL_NAV_DOMAIN_IDS,
  allNavDomainsEnabledMap,
  getActiveMissionId,
  missionDomainMap,
  parseFirstRunQueryParam,
  shouldShowFirstRunCard,
} from './firstRunMissions.js';

describe('firstRunMissions data', () => {
  it('stages the four PortOS slices on their natural entry points and built-in dashboard layouts', () => {
    expect(FIRST_RUN_MISSIONS.map((m) => [m.id, m.to, m.layoutId])).toEqual([
      ['creative-studio', '/start-story', 'studio'],
      ['personal-knowledge', '/brain/inbox', 'daily-focus'],
      ['run-my-machines', '/apps', 'ops'],
      ['delegate-work', '/cos/tasks', 'agent-watch'],
    ]);
  });

  it('partitions only navigation domain ids, never functional instance features', () => {
    const visibleIds = [...new Set(FIRST_RUN_MISSIONS.flatMap((m) => m.domains))];
    const hiddenIds = [...new Set(FIRST_RUN_MISSIONS.flatMap((m) => m.hiddenDomains))];
    const allIds = [...new Set([...visibleIds, ...hiddenIds])];

    expect(allIds.sort()).toEqual([
      'brain',
      'brain-training',
      'calendar',
      'comms',
      'cos',
      'create',
      'devtools',
      'health',
      'identity',
      'models',
    ]);
    expect(allIds).not.toContain('post');
    expect(allIds).not.toContain('gsd');
    expect(allIds).not.toContain('datadog');
    expect(allIds).not.toContain('jira');
    expect(allIds).not.toContain('eidoverse');
    expect(allIds).not.toContain('facetime');

    // Every mission explicitly partitions all optional nav domains into visible or hidden.
    for (const mission of FIRST_RUN_MISSIONS) {
      const visibleSet = new Set(mission.domains);
      const hiddenSet = new Set(mission.hiddenDomains);
      for (const domainId of OPTIONAL_NAV_DOMAIN_IDS) {
        expect(visibleSet.has(domainId) !== hiddenSet.has(domainId)).toBe(true);
      }
    }
  });

  it('keeps the query-param and durable-setting names stable', () => {
    expect(FIRST_RUN_QUERY_PARAM).toBe('firstRun');
    expect(FIRST_RUN_HIDE_SETTING).toBe('hideFirstRunCard');
    expect(FIRST_RUN_PATH).toBe('/');
  });
});

describe('parseFirstRunQueryParam', () => {
  it('forces on/off from the demonstration contract and ignores anything else', () => {
    expect(parseFirstRunQueryParam('1')).toBe(true);
    expect(parseFirstRunQueryParam('on')).toBe(true);
    expect(parseFirstRunQueryParam('TRUE')).toBe(true);
    expect(parseFirstRunQueryParam('0')).toBe(false);
    expect(parseFirstRunQueryParam('off')).toBe(false);
    expect(parseFirstRunQueryParam('false')).toBe(false);
    expect(parseFirstRunQueryParam(null)).toBe(null);
    expect(parseFirstRunQueryParam('')).toBe(null);
    expect(parseFirstRunQueryParam('maybe')).toBe(null);
  });
});

describe('missionDomainMap / getActiveMissionId', () => {
  const creative = FIRST_RUN_MISSIONS.find((m) => m.id === 'creative-studio');

  it('builds a complete boolean map across all optional nav domains for atomic updates', () => {
    expect(missionDomainMap(creative)).toEqual({
      brain: false,
      calendar: false,
      cos: false,
      comms: false,
      create: true,
      devtools: false,
      health: false,
      models: true,
      identity: false,
      'brain-training': false,
    });
  });

  it('builds a map re-enabling every optional nav domain', () => {
    const allEnabled = allNavDomainsEnabledMap();
    expect(Object.keys(allEnabled).sort()).toEqual([...OPTIONAL_NAV_DOMAIN_IDS].sort());
    expect(Object.values(allEnabled).every((value) => value === true)).toBe(true);
  });

  it('identifies the active mission when current navDomains match its scope', () => {
    const creativeState = OPTIONAL_NAV_DOMAIN_IDS.map((id) => ({
      id,
      enabled: creative.domains.includes(id),
    }));
    expect(getActiveMissionId(creativeState)).toBe('creative-studio');

    // All domains visible matches no scoped mission.
    const allVisible = OPTIONAL_NAV_DOMAIN_IDS.map((id) => ({ id, enabled: true }));
    expect(getActiveMissionId(allVisible)).toBe(null);
    expect(getActiveMissionId(null)).toBe(null);
  });
});

describe('shouldShowFirstRunCard', () => {
  const shown = {
    pathname: '/',
    queryForce: null,
    settingsLoaded: true,
    hideSetting: false,
    sessionDismissed: false,
  };

  it('shows on / once settings have loaded and nothing has dismissed it', () => {
    expect(shouldShowFirstRunCard(shown)).toBe(true);
  });

  it('never shows off the dashboard index (deep links / ⌘K / voice ui_navigate)', () => {
    expect(shouldShowFirstRunCard({ ...shown, pathname: '/apps' })).toBe(false);
    expect(shouldShowFirstRunCard({ ...shown, pathname: '/start-story' })).toBe(false);
    expect(shouldShowFirstRunCard({ ...shown, pathname: '/brain/inbox' })).toBe(false);
    expect(shouldShowFirstRunCard({ ...shown, pathname: '/cos/tasks' })).toBe(false);
  });

  it('hides until the durable setting has been read, so a suppressed install does not flash', () => {
    expect(shouldShowFirstRunCard({ ...shown, settingsLoaded: false })).toBe(false);
  });

  it('hides for a durable suppress and for a session dismiss', () => {
    expect(shouldShowFirstRunCard({ ...shown, hideSetting: true })).toBe(false);
    expect(shouldShowFirstRunCard({ ...shown, sessionDismissed: true })).toBe(false);
  });

  it('lets ?firstRun= force on or off without inventing extra persistence', () => {
    expect(shouldShowFirstRunCard({ ...shown, hideSetting: true, queryForce: true })).toBe(true);
    expect(shouldShowFirstRunCard({ ...shown, sessionDismissed: true, queryForce: true })).toBe(true);
    expect(shouldShowFirstRunCard({ ...shown, queryForce: false })).toBe(false);
    expect(shouldShowFirstRunCard({ ...shown, pathname: '/apps', queryForce: true })).toBe(false);
  });
});

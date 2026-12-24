// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  FIRST_RUN_HIDE_SETTING,
  FIRST_RUN_MISSIONS,
  FIRST_RUN_PATH,
  FIRST_RUN_QUERY_PARAM,
  OPTIONAL_DOMAIN_FEATURE_IDS,
  featuresToDisable,
  featuresToEnable,
  getActiveMissionId,
  missionFeatureUpdates,
  parseFirstRunQueryParam,
  shouldShowFirstRunCard,
} from './firstRunMissions.js';

describe('firstRunMissions data', () => {
  it('stages the four PortOS slices on their natural entry points', () => {
    expect(FIRST_RUN_MISSIONS.map((m) => [m.id, m.to])).toEqual([
      ['creative-studio', '/start-story'],
      ['personal-knowledge', '/brain/inbox'],
      ['run-my-machines', '/apps'],
      ['delegate-work', '/cos/tasks'],
    ]);
  });

  it('only names known Settings → Features ids, never auto-detected integrations', () => {
    const enabledIds = [...new Set(FIRST_RUN_MISSIONS.flatMap((m) => m.features))];
    const disabledIds = [...new Set(FIRST_RUN_MISSIONS.flatMap((m) => m.disabledFeatures))];
    const allIds = [...new Set([...enabledIds, ...disabledIds])];

    expect(allIds.sort()).toEqual([
      'brain',
      'calendar',
      'comms',
      'cos',
      'create',
      'devtools',
      'gsd',
      'health',
      'identity',
      'models',
      'post',
    ]);
    expect(allIds).not.toContain('datadog');
    expect(allIds).not.toContain('jira');
    expect(allIds).not.toContain('eidoverse');
    expect(allIds).not.toContain('facetime');

    // Every mission explicitly partitions all optional domain features into enabled or disabled.
    for (const mission of FIRST_RUN_MISSIONS) {
      const enabledSet = new Set(mission.features);
      const disabledSet = new Set(mission.disabledFeatures);
      for (const domainId of OPTIONAL_DOMAIN_FEATURE_IDS) {
        expect(enabledSet.has(domainId) !== disabledSet.has(domainId)).toBe(true);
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

describe('featuresToEnable / featuresToDisable / missionFeatureUpdates', () => {
  const knowledge = FIRST_RUN_MISSIONS.find((m) => m.id === 'personal-knowledge');
  const creative = FIRST_RUN_MISSIONS.find((m) => m.id === 'creative-studio');

  it('writes only matching features that are not already on', () => {
    expect(featuresToEnable(knowledge, [
      { id: 'brain', enabled: true },
      { id: 'calendar', enabled: true },
      { id: 'health', enabled: false },
      { id: 'identity', enabled: true },
    ])).toEqual(['health']);
    expect(featuresToEnable(knowledge, [
      { id: 'brain', enabled: true },
      { id: 'calendar', enabled: true },
      { id: 'health', enabled: true },
      { id: 'identity', enabled: true },
    ])).toEqual([]);
    expect(featuresToEnable(knowledge, [])).toEqual(['brain', 'calendar', 'health', 'identity']);
    expect(featuresToEnable(creative, [
      { id: 'create', enabled: true },
      { id: 'models', enabled: true },
    ])).toEqual([]);
  });

  it('disables only listed disabledFeatures that are not already off', () => {
    const mostlyOff = OPTIONAL_DOMAIN_FEATURE_IDS.map((id) => ({
      id,
      enabled: id === 'brain' || id === 'devtools' || id === 'create',
    }));
    expect(featuresToDisable(creative, mostlyOff)).toEqual(['brain', 'devtools']);
    expect(featuresToDisable(creative, [])).toEqual(creative.disabledFeatures);
  });

  it('combines enable and disable updates for a mission', () => {
    const state = OPTIONAL_DOMAIN_FEATURE_IDS.map((id) => ({
      id,
      enabled: id === 'models' || id === 'brain',
    }));
    expect(missionFeatureUpdates(creative, state)).toEqual([
      { id: 'create', enabled: true },
      { id: 'brain', enabled: false },
    ]);
  });

  it('identifies the active mission when current features match its domain scope', () => {
    const creativeState = OPTIONAL_DOMAIN_FEATURE_IDS.map((id) => ({
      id,
      enabled: creative.features.includes(id),
    }));
    expect(getActiveMissionId(creativeState)).toBe('creative-studio');

    // All domains enabled matches no scoped mission.
    const allEnabled = OPTIONAL_DOMAIN_FEATURE_IDS.map((id) => ({ id, enabled: true }));
    expect(getActiveMissionId(allEnabled)).toBe(null);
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

// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { PORTOS_APP_ID } from '../../lib/appIdentity';
import {
  APP_DETAIL_TABS, appUsesJira, getAppFeatureOverride, getAppTypeLabel,
  isAppFeatureEnabled, isLaunchVideoDisabled, isNonPm2App, isNonPm2Type, isStandardizable, NON_PM2_TYPES
} from './constants';

const featureEntry = (id) => APP_DETAIL_TABS.find(tab => tab.id === id);

describe('appUsesJira', () => {
  it('is false for an app with no JIRA config at all', () => {
    expect(appUsesJira({ id: 'a', workTracker: 'auto' })).toBe(false);
    expect(appUsesJira({ id: 'a' })).toBe(false);
    expect(appUsesJira(null)).toBe(false);
  });

  it('is true once the integration is enabled', () => {
    expect(appUsesJira({ jira: { enabled: true } })).toBe(true);
  });

  it('is true when JIRA is the chosen work tracker, before any integration config exists', () => {
    // The bootstrap path: the JIRA tab hosts its own config panel, so this is
    // what makes the tab reachable for a never-configured app.
    expect(appUsesJira({ workTracker: 'jira' })).toBe(true);
  });

  it('is false for a disabled integration left behind by a previous setup', () => {
    expect(appUsesJira({ workTracker: 'github', jira: { enabled: false, projectKey: 'PROJ' } })).toBe(false);
  });
});

describe('managed-app feature overrides', () => {
  it('marks DataDog and JIRA as feature-gated detail tabs', () => {
    expect(featureEntry('datadog').feature).toBe('datadog');
    expect(featureEntry('jira').feature).toBe('jira');
  });

  it('inherits the global setting when no app override exists', () => {
    expect(getAppFeatureOverride({ id: 'a' }, 'datadog')).toBeNull();
    expect(isAppFeatureEnabled({ id: 'a' }, 'datadog', true)).toBe(true);
    expect(isAppFeatureEnabled({ id: 'a' }, 'datadog', false)).toBe(false);
  });

  it('lets true and false app overrides outrank the global setting', () => {
    const app = { id: 'a', featureOverrides: { datadog: true, jira: false } };
    expect(isAppFeatureEnabled(app, 'datadog', false)).toBe(true);
    expect(isAppFeatureEnabled(app, 'jira', true)).toBe(false);
    expect(getAppFeatureOverride(app, 'datadog')).toBe(true);
    expect(getAppFeatureOverride(app, 'jira')).toBe(false);
  });

  it('uses a null app override to return to the global setting', () => {
    const app = { id: 'a', datadog: { enabled: true }, featureOverrides: { datadog: null } };
    expect(getAppFeatureOverride(app, 'datadog')).toBeNull();
    expect(isAppFeatureEnabled(app, 'datadog', false)).toBe(false);
  });

  it('keeps legacy integration and JIRA-tracker signals working', () => {
    expect(isAppFeatureEnabled({ datadog: { enabled: true } }, 'datadog', false)).toBe(true);
    expect(isAppFeatureEnabled({ jira: { enabled: true } }, 'jira', false)).toBe(true);
    expect(isAppFeatureEnabled({ workTracker: 'jira' }, 'jira', false)).toBe(true);
    expect(isAppFeatureEnabled({ jira: { enabled: false }, workTracker: 'github' }, 'jira', true)).toBe(false);
  });
});

describe('isLaunchVideoDisabled', () => {
  it('keeps launch videos available for PortOS while disabling Eidoverse Worlds', () => {
    expect(isLaunchVideoDisabled({ id: PORTOS_APP_ID })).toBe(false);
    expect(isLaunchVideoDisabled({ id: 'eidoverse-worlds' })).toBe(true);
    expect(isLaunchVideoDisabled({ id: 'eidoverse' })).toBe(true);
    expect(isLaunchVideoDisabled({ id: 'custom-id', pm2ProcessNames: ['eidoverse-worlds'] })).toBe(true);

    expect(isLaunchVideoDisabled({ id: 'standard-app', pm2ProcessNames: ['standard-app'] })).toBe(false);
    expect(isLaunchVideoDisabled(null)).toBe(false);
  });

  it('shows the PortOS launch-video detail tab while hiding Eidoverse Worlds', () => {
    const launchVideoTab = featureEntry('launch-video');
    expect(typeof launchVideoTab.visibleWhen).toBe('function');
    expect(launchVideoTab.visibleWhen({ id: PORTOS_APP_ID })).toBe(true);
    expect(launchVideoTab.visibleWhen({ id: 'eidoverse-worlds' })).toBe(false);
    expect(launchVideoTab.visibleWhen({ id: 'my-app' })).toBe(true);
  });
});

describe('non-runnable tooling and new framework app types', () => {
  it('treats tooling as non-PM2 and non-standardizable without widening Apple NON_PM2_TYPES', () => {
    expect(NON_PM2_TYPES.has('tooling')).toBe(false);
    expect(isNonPm2Type('tooling')).toBe(true);
    expect(isNonPm2App({ type: 'tooling' })).toBe(true);
    expect(isNonPm2App({ type: 'tooling', lifecycle: { start: 'echo ok' } })).toBe(false);
    expect(isStandardizable('tooling')).toBe(false);
    expect(isStandardizable('flutter')).toBe(false);
    expect(isStandardizable('nuxt')).toBe(true);
    expect(isStandardizable('vite+node')).toBe(true);
  });

  it('provides human-readable labels for nuxt, vite+node, flutter, and tooling', () => {
    expect(getAppTypeLabel('nuxt')).toBe('💚 Nuxt');
    expect(getAppTypeLabel('vite+node')).toBe('⚡ Vite + Node');
    expect(getAppTypeLabel('flutter')).toBe('🐦 Flutter');
    expect(getAppTypeLabel('tooling')).toBe('🛠️ Tooling');
  });
});

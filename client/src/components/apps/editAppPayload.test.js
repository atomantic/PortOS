import { describe, it, expect } from 'vitest';
import { buildAppSavePayload } from './editAppPayload';
import { buildInitialAppForm } from './editAppValidation';

const BASE_APP = { id: 'app-1', name: 'My App', repoPath: '/repo/my-app', workTracker: 'auto' };

function save(app, overrides) {
  const initialForm = buildInitialAppForm(app);
  return buildAppSavePayload(initialForm, { ...initialForm, ...overrides }, app);
}

describe('buildAppSavePayload mergeHandoffMinQueuedRuns', () => {
  it('sends the threshold as a number when set', () => {
    expect(save(BASE_APP, { mergeHandoffMinQueuedRuns: ' 25 ' })).toEqual({ mergeHandoffMinQueuedRuns: 25 });
  });

  it('sends null when a saved threshold is cleared, turning handoff off', () => {
    const app = { ...BASE_APP, mergeHandoffMinQueuedRuns: 25 };
    expect(save(app, { mergeHandoffMinQueuedRuns: '' })).toEqual({ mergeHandoffMinQueuedRuns: null });
  });

  it('omits the key when the field is unchanged', () => {
    const app = { ...BASE_APP, mergeHandoffMinQueuedRuns: 25 };
    expect(save(app, {})).not.toHaveProperty('mergeHandoffMinQueuedRuns');
  });
});

describe('buildAppSavePayload description', () => {
  const app = { ...BASE_APP, description: 'Old text' };

  it('loads the stored description into the form', () => {
    expect(buildInitialAppForm(app).description).toBe('Old text');
    expect(buildInitialAppForm({ ...BASE_APP, description: 5 }).description).toBe('');
  });

  it('sends the trimmed description when edited', () => {
    expect(save(app, { description: '  New text ' })).toEqual({ description: 'New text' });
  });

  it('sends an empty string when cleared', () => {
    expect(save(app, { description: '' })).toEqual({ description: '' });
  });

  it('omits the key when unchanged', () => {
    expect(save(app, {})).not.toHaveProperty('description');
  });
});

it('keeps the DataDog settings when DataDog is turned off (#26049)', () => {
  const datadog = { enabled: true, instanceId: 'dd-1', serviceName: 'web', environment: 'prod' };
  expect(save({ ...BASE_APP, datadog }, { datadogEnabled: false })).toEqual({ datadog: { ...datadog, enabled: false } });
});

describe('buildAppSavePayload collaborator mode and issueFilingLabels', () => {
  it('defaults collaborator apps to leave-open in initial form when defaultPrCompletion is absent', () => {
    const initial = buildInitialAppForm({ ...BASE_APP, contributionMode: 'collaborator' });
    expect(initial.contributionMode).toBe('collaborator');
    expect(initial.defaultPrCompletion).toBe('leave-open');
  });

  it('splits comma-separated issueFilingLabels and sends empty array when cleared', () => {
    expect(save(BASE_APP, { issueFilingLabels: 'conductor:skip, area:ui' })).toEqual({
      issueFilingLabels: ['conductor:skip', 'area:ui'],
    });
    expect(save({ ...BASE_APP, issueFilingLabels: ['conductor:skip'] }, { issueFilingLabels: '' })).toEqual({
      issueFilingLabels: [],
    });
  });

  it('persists useStandardIssueLabels changes when toggled', () => {
    expect(buildInitialAppForm(BASE_APP).useStandardIssueLabels).toBe(false);
    expect(save(BASE_APP, { useStandardIssueLabels: true })).toEqual({ useStandardIssueLabels: true });
    expect(save({ ...BASE_APP, useStandardIssueLabels: true }, { useStandardIssueLabels: false })).toEqual({
      useStandardIssueLabels: false,
    });
  });
});

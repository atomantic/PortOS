// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { blankJobForm, jobFormPayload, validateJobForm } from './jobForm';

const providers = [{ id: 'claude-code', name: 'Claude', type: 'cli', enabled: true, models: ['m'], defaultModel: 'm' }];
const ctx = { providers, activeProviderId: 'claude-code' };
const valid = (patch = {}) => blankJobForm({ name: 'N', promptTemplate: 'P', ...patch });

describe('validateJobForm', () => {
  it('accepts a complete agent job', () => {
    expect(validateJobForm(valid(), ctx)).toBeNull();
  });

  it('requires a name, then a prompt or shell command', () => {
    expect(validateJobForm(valid({ name: '  ' }), ctx)).toBe('Name is required');
    expect(validateJobForm(valid({ promptTemplate: ' ' }), ctx)).toMatch(/Prompt template/);
    expect(validateJobForm(valid({ type: 'shell', command: '' }), ctx)).toMatch(/Command/);
    expect(validateJobForm(valid({ type: 'shell', command: 'ls', promptTemplate: '' }), ctx)).toBeNull();
  });

  it('requires a runnable provider only once providers are known', () => {
    expect(validateJobForm(valid({ providerId: 'missing' }), ctx)).toMatch(/provider/);
    expect(validateJobForm(valid(), { providers: [], activeProviderId: '' })).toBeNull();
  });

  it('accepts a custom combination that runs a CLI or TUI, and refuses an API one', () => {
    expect(validateJobForm(valid({ providerId: 'claude.tui@example' }), ctx)).toBeNull();
    expect(validateJobForm(valid({ providerId: 'direct.api@example' }), ctx)).toMatch(/CLI coding agent provider/);
  });

  it('requires a recurrence or a 5-field cron expression in cron mode', () => {
    expect(validateJobForm(valid({ scheduleMode: 'cron', cronExpression: '* * *' }), ctx)).toMatch(/schedule expression/);
    expect(validateJobForm(valid({ scheduleMode: 'cron', cronExpression: '0 9 * * 1' }), ctx)).toBeNull();
    expect(validateJobForm(valid({ scheduleMode: 'cron', cronSchedule: { frequency: 'daily' } }), ctx)).toBeNull();
  });

  it('rejects a blank required configuration field', () => {
    const form = valid({ formFields: [{ key: 'topic', label: 'Topic', required: true }], formValues: {} });
    expect(validateJobForm(form, ctx)).toBe('Fill in Topic');
  });
});

describe('jobFormPayload', () => {
  it('drops the form-only schedule mode and clears agent-only shell fields', () => {
    const payload = jobFormPayload(valid({ name: ' Job ', type: 'shell', command: 'ls', appId: 'a', providerId: 'x' }));
    expect(payload).toMatchObject({ name: 'Job', command: 'ls', appId: null, providerId: null, interval: 'daily' });
    expect(payload).not.toHaveProperty('scheduleMode');
  });

  it('lets locked values win over the form', () => {
    const payload = jobFormPayload(valid({ appId: 'other', type: 'shell' }), { appId: 'app-1', type: 'agent' });
    expect(payload).toMatchObject({ appId: 'app-1', type: 'agent', command: null });
  });
});

describe('validateJobForm shell jobs', () => {
  it('ignores a stale required agent field once the job is a shell job', () => {
    const form = valid({ type: 'shell', command: 'ls', formFields: [{ key: 't', label: 'T', required: true }], formValues: {} });
    expect(validateJobForm(form, ctx)).toBeNull();
  });
});

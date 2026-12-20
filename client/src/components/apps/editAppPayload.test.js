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

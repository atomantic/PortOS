// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { reviewerModelsToDefaults, reviewerEffortsToDefaults } from './reviewerModels';

describe('reviewer pin defaults for the slice PATCH', () => {
  it('sends an explicit null for an unpinned reviewer so the merge clears a stored pin', () => {
    const models = reviewerModelsToDefaults({});
    const scalars = Object.entries(models).filter(([key]) => key.endsWith('Model'));
    expect(scalars.length).toBeGreaterThan(0);
    for (const [, value] of scalars) expect(value).toBeNull();
    expect(models.providerModels).toEqual({});
  });

  it('keeps a pinned reviewer as its value and clears the others', () => {
    const efforts = reviewerEffortsToDefaults({ claude: 'high' });
    expect(efforts.claudeEffort).toBe('high');
    const cleared = Object.entries(efforts).filter(([key, value]) => key.endsWith('Effort') && key !== 'claudeEffort' && value === null);
    expect(cleared.length).toBeGreaterThan(0);
  });
});

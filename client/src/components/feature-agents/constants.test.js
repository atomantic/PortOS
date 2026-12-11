import { describe, it, expect } from 'vitest';
import { AUTONOMY_OPTIONS, PRIORITY_OPTIONS } from './constants';
import { featureAgentAutonomySchema, featureAgentPrioritySchema } from '../../../../server/lib/agent/agentValidation.js';

describe('feature agent option lists', () => {
  it('autonomy options equal the server enum, in order', () => {
    expect(AUTONOMY_OPTIONS.map(o => o.value)).toEqual(featureAgentAutonomySchema.options);
  });
  it('priority options equal the server enum, in order', () => {
    expect(PRIORITY_OPTIONS.map(o => o.value)).toEqual(featureAgentPrioritySchema.options);
  });
});

// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { AUTONOMY_OPTIONS, PRIORITY_OPTIONS } from './constants';
import { featureAgentAutonomySchema, featureAgentPrioritySchema } from '../../../../server/lib/agent/agentValidation.js';

describe('feature agent option lists', () => {
  it('offers two run modes while the server schema accepts legacy stored values', () => {
    expect(AUTONOMY_OPTIONS.map(o => o.value)).toEqual(['scheduled', 'standby']);
    expect(featureAgentAutonomySchema.options).toEqual(['standby', 'assistant', 'manager', 'yolo']);
  });
  it('priority options equal the server enum, in order', () => {
    expect(PRIORITY_OPTIONS.map(o => o.value)).toEqual(featureAgentPrioritySchema.options);
  });
});

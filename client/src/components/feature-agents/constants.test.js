// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { AUTONOMY_OPTIONS, PRIORITY_OPTIONS, describeFeatureAgentSchedule } from './constants';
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


describe('Feature Agent schedule summaries', () => {
  it('keeps the legacy summary and includes configured quiet windows', () => {
    const first = { start: '22:00', end: '07:00' };
    expect(describeFeatureAgentSchedule({ mode: 'continuous' })).toBe('Continuous');
    expect(describeFeatureAgentSchedule({ mode: 'continuous', pauseBetweenRunsMs: 0 })).toBe('Continuous (no delay)');
    expect(describeFeatureAgentSchedule({ mode: 'continuous', pauseBetweenRunsMs: 300000 })).toBe('Continuous (5m delay)');
    expect(describeFeatureAgentSchedule({ mode: 'continuous', pauseBetweenRunsMs: 30000 })).toBe('Continuous (30s delay)');
    expect(describeFeatureAgentSchedule({ mode: 'interval', timezone: 'America/Los_Angeles', quietHours: [first] }))
      .toBe('Interval · America/Los_Angeles · Quiet 22:00–07:00');
    expect(describeFeatureAgentSchedule({ mode: 'cron', cronExpression: '0 9 * * *', quietHours: [first, { start: '10:00', end: '15:00' }] }))
      .toMatch(/ · 2 quiet windows$/);
  });
});

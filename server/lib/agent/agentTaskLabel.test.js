import { describe, expect, it } from 'vitest';
import { taskResultLine, taskTopicLabel } from './agentTaskLabel.js';

describe('taskTopicLabel', () => {
  it('reduces a swarm block to its topic', () => {
    expect(taskTopicLabel('# ⚡ SWARM MODE — claim and ship up to 6 independent issues in parallel\n\n**This run operates in…'))
      .toBe('claim and ship up to 6 independent issues in parallel');
  });

  it('drops a [Tag: App] prefix and keeps only the first line', () => {
    expect(taskTopicLabel('[Improvement: ExampleApp] Privacy and data-governance audit\n\nAudit how ExampleApp handles data.'))
      .toBe('Privacy and data-governance audit');
  });

  it('skips scaffolding-only lines and returns empty when nothing is left', () => {
    expect(taskTopicLabel('#\n---\nRefactor the widget registry')).toBe('Refactor the widget registry');
    expect(taskTopicLabel('')).toBe('');
    expect(taskTopicLabel(undefined)).toBe('');
  });
});

describe('taskResultLine', () => {
  it('takes the first body line without markdown marks', () => {
    expect(taskResultLine('## Summary\n\n- Fixed **issue** `#1` in [the queue](https://example.com)\n- more'))
      .toBe('Fixed issue #1 in the queue');
  });

  it('keeps underscores and lone asterisks inside identifiers', () => {
    expect(taskResultLine('Renamed task_id and matched a *.js glob')).toBe('Renamed task_id and matched a *.js glob');
  });

  it('returns null without a usable line', () => {
    expect(taskResultLine('## Summary\n\n---\n')).toBeNull();
    expect(taskResultLine('')).toBeNull();
    expect(taskResultLine(undefined)).toBeNull();
  });
});

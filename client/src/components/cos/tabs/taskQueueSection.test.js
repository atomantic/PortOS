// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { TASK_STATUS_VALUES } from '../../../../../server/lib/taskParser.js';
import { TASK_QUEUE_SECTIONS, createTaskQueueContext, taskQueueSection, groupBySection } from './taskQueueSection';

const ctx = (options) => createTaskQueueContext({ agents: [], agentsLoaded: true, agentsError: null, ...options });

describe('taskQueueSection', () => {
  it('places every known status in exactly one real section, so a new status cannot go invisible', () => {
    for (const status of TASK_STATUS_VALUES) {
      const task = { id: `t-${status}`, status, metadata: {} };
      const groups = groupBySection([task], ctx());
      const homes = TASK_QUEUE_SECTIONS.filter(section => groups[section].includes(task));
      expect(homes, status).toHaveLength(1);
      expect(Object.keys(groups).sort()).toEqual([...TASK_QUEUE_SECTIONS].sort());
    }
  });

  it('maps the settled statuses to their own sections', () => {
    const section = status => taskQueueSection({ id: 'x', status, metadata: {} }, ctx());
    expect(section('challenged')).toBe('challenged');
    expect(section('blocked')).toBe('blocked');
    expect(section('completed')).toBe('completed');
    expect(section('pending')).toBe('pending');
    expect(section('in_progress')).toBe('pending');
  });

  it('moves a task with a running agent to active, including mid-spawn pending ones', () => {
    const agents = [{ id: 'a1', taskId: 't1', status: 'running', startedAt: new Date().toISOString() }];
    const context = ctx({ agents });
    expect(taskQueueSection({ id: 't1', status: 'in_progress', metadata: {} }, context)).toBe('active');
    expect(taskQueueSection({ id: 't1', status: 'pending', metadata: {} }, context)).toBe('active');
  });

  it('files an in_progress task as unconfirmed while agent status is unknown', () => {
    const context = ctx({ agentsLoaded: false });
    expect(taskQueueSection({ id: 't1', status: 'in_progress', metadata: {} }, context)).toBe('unconfirmed');
  });
});

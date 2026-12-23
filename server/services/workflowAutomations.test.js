import { describe, it, expect, vi } from 'vitest';
import { buildAutomationNodes, collectSystemAutomations, humanizeAutomationId } from './workflowAutomations.js';
import { projectWorkflowTimeline } from './workflow.js';

vi.mock('./quotaBurnStore.js', () => ({
  getQuotaBurnConfig: async () => ({ enabled: true, checkIntervalMinutes: 30 }),
  getQuotaBurnRuns: async () => [{ trigger: 'scheduled', at: '2026-12-04T09:00:00.000Z', lastAt: '2026-12-04T11:30:00.000Z', count: 6 }],
}));
vi.mock('./loops.js', () => ({ getLoops: async () => [] }));

const NOW = Date.parse('2026-12-04T12:00:00.000Z');

it('anchors Quota Burn on the latest cycle of a collapsed run row', async () => {
  const quota = (await collectSystemAutomations()).find((node) => node.id === 'automation:quota-burn');
  expect(quota.lastRun).toBe('2026-12-04T11:30:00.000Z');
});

describe('system automations on the timeline', () => {
  it('reports scheduler events except those the job and task tracks already draw', () => {
    const nodes = buildAutomationNodes({
      events: [
        { id: 'backup-daily', type: 'cron', cron: '0 2 * * *', active: true, metadata: { source: 'backupScheduler' } },
        { id: 'job:job-daily-briefing', type: 'once', nextRunAt: NOW + 1000, active: true },
        { id: 'cos-improvement-check', type: 'once', nextRunAt: NOW + 1000, active: true },
        { id: 'brain-source-watch-check', type: 'interval', intervalMs: 60_000, nextRunAt: NOW + 60_000, active: true },
        { id: 'backup-missed-slot-catchup', type: 'once', nextRunAt: null, active: true },
      ],
    });
    expect(nodes.map(node => [node.id, node.background])).toEqual([
      ['automation:backup-daily', false],
      ['automation:brain-source-watch-check', true],
    ]);
    expect(nodes[0].schedule.cronExpression).toBe('0 2 * * *');
  });

  it('adds Quota Burn and running loops as agent-spending tracks', () => {
    const nodes = buildAutomationNodes({
      quotaBurn: { enabled: true, intervalMs: 30 * 60_000, lastRunAt: NOW },
      loops: [{ id: 'l1', name: 'Nightly digest', status: 'running', intervalMs: 3_600_000, lastRun: NOW }, { id: 'l2', status: 'stopped', intervalMs: 60_000 }],
    });
    expect(nodes.map(node => [node.label, node.spawnsAgents, node.background])).toEqual([
      ['Loop · Nightly digest', true, false],
      ['Quota Burn check', true, false],
    ]);
  });

  it('draws a running loop once even though it also registers a scheduler event', () => {
    const nodes = buildAutomationNodes({
      events: [{ id: 'loop:l1', type: 'interval', intervalMs: 3_600_000, active: true, metadata: { source: 'loops' } }],
      loops: [{ id: 'l1', name: 'Nightly digest', status: 'running', intervalMs: 3_600_000, lastRun: NOW }],
    });
    expect(nodes.map(node => node.id)).toEqual(['automation:loop:l1']);
  });

  it('projects automations and never rings a collision for one that runs no agent', () => {
    const [backup] = buildAutomationNodes({ events: [{ id: 'backup-daily', type: 'cron', cron: '0 13 * * *', active: true }] });
    const job = { id: 'job:x', kind: 'job', enabled: true, label: 'X', schedule: { type: 'custom', cronExpression: '5 13 * * *' }, lastRun: null };
    const [quota] = buildAutomationNodes({ quotaBurn: { enabled: true, intervalMs: 24 * 3_600_000, lastRunAt: Date.parse('2026-12-03T13:10:00.000Z') } });
    const timeline = projectWorkflowTimeline([backup, job, quota], { start: new Date(NOW), end: new Date(NOW + 3 * 3_600_000), timezone: 'UTC' });
    const byNode = Object.fromEntries(timeline.occurrences.map(item => [item.nodeId, item]));
    expect(byNode['automation:backup-daily']).toMatchObject({ at: '2026-12-04T13:00:00.000Z', collision: false });
    expect(byNode['job:x'].collision).toBe(true);
    expect(byNode['automation:quota-burn']).toMatchObject({ at: '2026-12-04T13:10:00.000Z', collision: true });
  });

  it('names an automation from its id when no short description exists', () => {
    expect(humanizeAutomationId('youtube-sync')).toBe('Youtube sync');
  });
});

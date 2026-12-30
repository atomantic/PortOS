import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

// An in-memory thread store behind the brainStorage calls the service makes.
// Each call yields a turn like real disk I/O, so overlapping requests interleave.
const store = new Map();
const tick = () => new Promise((resolve) => setImmediate(resolve));
vi.mock('../services/brain/brainStorage.js', () => ({
  getThreadListRows: vi.fn(async () => { await tick(); return [...store.values()]; }),
  getThreadById: vi.fn(async (id) => { await tick(); return store.get(id) ?? null; }),
  createThread: vi.fn(async (data) => {
    await tick();
    const record = { id: `t${store.size + 1}`, ...data };
    store.set(record.id, record);
    return record;
  }),
  updateWith: vi.fn(async (_type, id, fn) => {
    const existing = store.get(id);
    if (!existing) return null;
    const updates = await fn({ ...existing });
    if (!updates) return null;
    const next = { ...existing, ...updates };
    store.set(id, next);
    return next;
  }),
}));

import * as brainStorage from '../services/brain/brainStorage.js';
import humanActionRoutes from './humanActions.js';

const app = express();
app.use(express.json());
app.use('/api/human-actions', humanActionRoutes);
app.use(errorMiddleware);

const step = (title, dueAt) => ({ title, dueAt, instructions: [`Do ${title}`], content: [{ label: 'Post text', text: 'Hello.' }] });
const planBody = (steps) => ({ planKey: 'promo-example', title: 'Promote "Example Song"', steps });

describe('/api/human-actions', () => {
  beforeEach(() => store.clear());

  it('schedules a plan as open, tagged threads, soonest first', async () => {
    const res = await request(app).post('/api/human-actions/plans').send(planBody([
      step('Second', '2026-10-08T18:00:00Z'),
      step('First', '2026-10-07T18:00:00-07:00'),
    ]));
    expect(res.status).toBe(201);
    expect(res.body.created.map((t) => t.title)).toEqual(['First', 'Second']);
    expect(res.body.created[0]).toMatchObject({
      status: 'open', source: 'human-action', nextAction: 'Do First', dueAt: '2026-10-08T01:00:00.000Z',
      tags: ['human-action', 'plan:promo-example'],
    });

    const list = await request(app).get('/api/human-actions?planKey=promo-example');
    expect(list.body.actions.map((t) => t.title)).toEqual(['First', 'Second']);
  });

  it('planning again archives the open steps and leaves finished ones alone', async () => {
    await request(app).post('/api/human-actions/plans').send(planBody([step('Old', '2026-10-07T18:00:00Z'), step('Done', '2026-10-07T19:00:00Z')]));
    store.set('t2', { ...store.get('t2'), status: 'done' });

    const res = await request(app).post('/api/human-actions/plans').send(planBody([step('New', '2026-10-09T18:00:00Z')]));
    expect(res.body.replaced).toBe(1);
    expect(store.get('t1').status).toBe('archived');
    expect(store.get('t2').status).toBe('done');
    const list = await request(app).get('/api/human-actions?planKey=promo-example&includeDone=true');
    expect(list.body.actions.map((t) => t.title)).toEqual(['Old', 'Done', 'New']);
  });

  it('runs overlapping requests for the same plan one after the other, so a retry never doubles the steps', async () => {
    const body = planBody([step('Only', '2026-10-07T18:00:00Z')]);
    await Promise.all([
      request(app).post('/api/human-actions/plans').send(body),
      request(app).post('/api/human-actions/plans').send(body),
    ]);
    const list = await request(app).get('/api/human-actions?planKey=promo-example');
    expect(list.body.actions.map((t) => t.title)).toEqual(['Only']);
  });

  it('refuses a step with no instructions or a due time without an offset', async () => {
    const noSteps = await request(app).post('/api/human-actions/plans').send(planBody([{ ...step('X', '2026-10-07T18:00:00Z'), instructions: [] }]));
    expect(noSteps.status).toBe(400);
    const naive = await request(app).post('/api/human-actions/plans').send(planBody([step('X', '2026-10-07T18:00:00')]));
    expect(naive.status).toBe(400);
    expect(store.size).toBe(0);
  });

  it('cancelling a plan archives open steps, preserves done steps, and succeeds idempotently when none are open', async () => {
    await request(app).post('/api/human-actions/plans').send(planBody([
      step('Open one', '2026-10-07T18:00:00Z'),
      step('Finished one', '2026-10-07T19:00:00Z'),
    ]));
    store.set('t2', { ...store.get('t2'), status: 'done' });

    const cancelled = await request(app).delete('/api/human-actions/plans/promo-example');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ planKey: 'promo-example', cancelled: 1 });
    expect(store.get('t1').status).toBe('archived');
    expect(store.get('t1').closedAt).toBeTruthy();
    expect(store.get('t2').status).toBe('done');

    const active = await request(app).get('/api/human-actions?planKey=promo-example');
    expect(active.body.actions).toEqual([]);

    const again = await request(app).delete('/api/human-actions/plans/promo-example');
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ planKey: 'promo-example', cancelled: 0 });
  });

  it('rejects cancelling a plan with an invalid planKey', async () => {
    const upper = await request(app).delete('/api/human-actions/plans/Bad_Key');
    expect(upper.status).toBe(400);
    const trailingDash = await request(app).delete('/api/human-actions/plans/promo-');
    expect(trailingDash.status).toBe(400);
  });

  it('serializes overlapping schedule and cancel calls for the same plan', async () => {
    const body = planBody([step('Soon', '2026-10-07T18:00:00Z')]);
    const [scheduled, cancelled] = await Promise.all([
      request(app).post('/api/human-actions/plans').send(body),
      request(app).delete('/api/human-actions/plans/promo-example'),
    ]);
    expect(scheduled.status).toBe(201);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.cancelled).toBe(1);
    const list = await request(app).get('/api/human-actions?planKey=promo-example');
    expect(list.body.actions).toEqual([]);
  });

  it('does not archive or count threads retagged to an ordinary or different-plan thread between list and lock', async () => {
    await request(app).post('/api/human-actions/plans').send(planBody([
      step('Still matching', '2026-10-07T18:00:00Z'),
      step('Retagged ordinary', '2026-10-07T19:00:00Z'),
      step('Retagged other plan', '2026-10-07T20:00:00Z'),
    ]));

    brainStorage.getThreadListRows.mockImplementationOnce(async () => {
      await tick();
      const snapshot = [...store.values()].map((row) => ({ ...row, tags: [...row.tags] }));
      // Simulate Brain PUT /threads/:id or peer sync retagging between list and lock.
      store.set('t2', { ...store.get('t2'), tags: ['notes'] });
      store.set('t3', { ...store.get('t3'), tags: ['human-action', 'plan:other-plan'] });
      return snapshot;
    });

    const cancelled = await request(app).delete('/api/human-actions/plans/promo-example');
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ planKey: 'promo-example', cancelled: 1 });
    expect(store.get('t1').status).toBe('archived');
    expect(store.get('t1').closedAt).toBeTruthy();
    expect(store.get('t2')).toMatchObject({ status: 'open', tags: ['notes'] });
    expect(store.get('t3')).toMatchObject({ status: 'open', tags: ['human-action', 'plan:other-plan'] });
  });
});

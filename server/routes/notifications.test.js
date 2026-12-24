import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import {
  notificationChangeResponse, notificationCountResponse, notificationListResponse, notificationsClearedResponse,
  notificationsReadAllResponse,
} from '../lib/apiContracts/responseSchemas.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// Real notifications service (JSON file) over a temp data root.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-notifications-routes-') }));
afterAll(cleanupTempDataRoots);

const notifications = await import('../services/notifications.js');
const { PATHS } = await import('../lib/fileUtils.js');
const { proposeMindRender } = await import('../services/persistent/mindRenderProposals.js');
const { adaptNotification } = await import('../services/reviewActionAdapters.js');
const { default: notificationsRoutes } = await import('./notifications.js');

const { HEALTH_ISSUE, TASK_APPROVAL, DAILY_POST_REMINDER } = notifications.NOTIFICATION_TYPES;

const note = (id, type, timestamp, read = false) => ({ id, type, title: id, read, timestamp });

// Write the file the service reads, then drop its cache so the next request loads it.
const seed = async (list) => {
  await mkdir(PATHS.data, { recursive: true });
  await writeFile(join(PATHS.data, 'notifications.json'), JSON.stringify({ version: 1, notifications: list }));
  notifications.invalidateCache();
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  const session = req.headers['x-test-host-session'];
  if (session === 'valid' || session === 'agent') req.portosAuthContext = {
    enabled: true, authenticated: true, method: 'session', ...(session === 'agent' && { sessionLabel: 'agent' }),
  };
  next();
});
app.use('/api/notifications', notificationsRoutes);
app.use(errorMiddleware);

const get = (path = '') => request(app).get(`/api/notifications${path}`);
const ids = (res) => res.body.map(({ id }) => id);

describe('notifications routes', () => {
  beforeEach(async () => {
    await seed([
      note('n1', HEALTH_ISSUE, '2025-01-01T00:00:00.000Z'),
      note('n2', HEALTH_ISSUE, '2025-01-02T00:00:00.000Z', true),
      note('n3', TASK_APPROVAL, '2025-01-03T00:00:00.000Z'),
      note('n4', HEALTH_ISSUE, '2025-01-04T00:00:00.000Z'),
      note('n5', DAILY_POST_REMINDER, '2025-01-05T00:00:00.000Z'),
    ]);
  });

  it('puts one pending, editable proposal in Review Hub with an opaque link', async () => {
    const input = { kind: 'video', backend: 'grok', prompt: 'A quiet moonlit library' };
    const first = await proposeMindRender(input);
    expect(await proposeMindRender(input)).toEqual(first);
    expect(first).toMatchObject({ status: 'proposed', link: '/review' });
    const [note] = await notifications.getNotifications({ type: notifications.NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL });
    expect(note.link).toBe(`/media/video?mindRenderProposal=${first.proposalId}`);
    expect(note.description).not.toContain(input.prompt);
    expect(note.metadata).not.toHaveProperty('prompt');
    expect(adaptNotification(note)).toMatchObject({ drillLabel: 'Review render prompt', actionKind: 'media.render-proposal' });
    const { getMindRenderProposal } = await import('../services/persistent/mindRenderProposals.js');
    await expect(getMindRenderProposal(first.proposalId)).resolves.toEqual(input);
    await expect(getMindRenderProposal('unrelated')).rejects.toMatchObject({ code: 'MIND_RENDER_PROPOSAL_NOT_FOUND' });
  });

  it('never leaks proposal text through notification updates or read responses', async () => {
    const input = { kind: 'image', backend: 'grok', prompt: 'A private dusk sketch' };
    const proposal = await proposeMindRender(input);
    const [note] = await notifications.getNotifications({ type: notifications.NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL });
    const changes = vi.fn();
    notifications.notificationEvents.on('updated', changes);
    try {
      const response = await request(app).post(`/api/notifications/${note.id}/read`).send({});
      expect(response.status).toBe(200);
      expect(JSON.stringify(response.body)).not.toContain(input.prompt);
      await notifications.updateNotificationDetails(note.id, { description: 'Review the image', link: note.link });
      await notifications.completeNotificationActions(({ id }) => id === note.id);
      expect(changes).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(changes.mock.calls)).not.toContain(input.prompt);
      await expect(proposeMindRender(input)).resolves.toEqual({ ...proposal, status: 'already-reviewed' });
      const removed = await notifications.removeNotification(note.id);
      expect(JSON.stringify(removed)).not.toContain(input.prompt);
    } finally {
      notifications.notificationEvents.off('updated', changes);
    }
  });

  it('does not expose a proposal prompt to a request without host authority', async () => {
    const proposed = await proposeMindRender({ kind: 'image', backend: 'grok', prompt: 'A private prompt' });
    const result = await get(`/render-proposal/${proposed.proposalId}`);
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).not.toContain('A private prompt');
    const url = `/render-proposal/${proposed.proposalId}`;
    expect((await get(url).set('x-test-host-session', 'agent')).status).toBe(403);
    const allowed = await get(url).set('x-test-host-session', 'valid');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['cache-control']).toBe('no-store');
    expect(allowed.body).toEqual({ kind: 'image', backend: 'grok', prompt: 'A private prompt' });
  });

  describe('GET /api/notifications', () => {
    it('lists a bare array, newest first', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual(['n5', 'n4', 'n3', 'n2', 'n1']);
    });

    it('returns the full visible unread count alongside the limited bell list', async () => {
      await seed([
        note('visible', HEALTH_ISSUE, '2025-01-01T00:00:00.000Z'),
        note('newest', HEALTH_ISSUE, '2025-01-02T00:00:00.000Z'),
        { ...note('hidden', TASK_APPROVAL, '2025-01-03T00:00:00.000Z'), historyHidden: true },
      ]);
      const res = await get('?limit=1&includeCount=true');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ notifications: [{ id: 'newest' }], count: 2 });
    });

    it('applies type and unreadOnly filters, then limit', async () => {
      expect(ids(await get(`?type=${HEALTH_ISSUE}&unreadOnly=true`))).toEqual(['n4', 'n1']);
      expect(ids(await get(`?type=${HEALTH_ISSUE}&unreadOnly=true&limit=1`))).toEqual(['n4']);
    });

    it.each(['limit=-1', 'limit=0', 'limit=1001', 'limit=abc', 'limit=1.5', 'type=invalid', 'type=a&type=b', 'unreadOnly=yes'])(
      'rejects %s with VALIDATION_ERROR',
      async (qs) => {
        const res = await get(`?${qs}`);
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('VALIDATION_ERROR');
      }
    );
  });

  describe('counts', () => {
    it('reports the unread count', async () => {
      expect((await get('/count')).body).toEqual({ count: 4 });
    });
  });

  describe('POST /api/notifications/:id/read', () => {
    it('marks one notification read, persisting it and lowering the unread count', async () => {
      const res = await request(app).post('/api/notifications/n1/read');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      expect(ids(await get('?unreadOnly=true'))).toEqual(['n5', 'n4', 'n3']);
      expect((await get('/count')).body).toEqual({ count: 3 });

      // The change reached disk, not just the in-memory cache.
      notifications.invalidateCache();
      expect((await get('/count')).body).toEqual({ count: 3 });
    });

    it('returns 404 when the notification is missing', async () => {
      expect((await request(app).post('/api/notifications/missing/read')).status).toBe(404);
    });
  });

  describe('POST /api/notifications/read-all', () => {
    it('marks every notification read', async () => {
      const res = await request(app).post('/api/notifications/read-all');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, updated: 4 });
      expect((await get('/count')).body).toEqual({ count: 0 });
      expect(ids(await get('?unreadOnly=true'))).toEqual([]);
    });
  });

  describe('DELETE /api/notifications/:id', () => {
    it('removes the notification from later lists', async () => {
      const res = await request(app).delete('/api/notifications/n5');
      expect(res.status).toBe(200);
      expect(ids(await get())).toEqual(['n4', 'n3', 'n2', 'n1']);
    });

    it('returns 404 when the notification is missing', async () => {
      expect((await request(app).delete('/api/notifications/missing')).status).toBe(404);
    });
  });

  describe('DELETE /api/notifications', () => {
    // Notifications whose source still owns an obligation (approvals) stay as hidden
    // history; everything else is dropped. Both leave the visible list empty.
    it('clears the visible list and the unread count', async () => {
      const res = await request(app).delete('/api/notifications');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, cleared: 5 });
      expect(ids(await get())).toEqual([]);
      expect((await get('/count')).body).toEqual({ count: 0 });
    });
  });
});

// The OpenAPI document publishes these schemas as the success bodies of the notification operations.
describe('notification responses match their published contracts', () => {
  const conforms = (schema, body) => expect(schema.safeParse(body), JSON.stringify(body)).toMatchObject({ success: true });

  it('covers list, snapshot, count, read, read-all, remove and clear', async () => {
    await seed([
      note('n1', HEALTH_ISSUE, '2025-01-01T00:00:00.000Z'),
      note('n2', DAILY_POST_REMINDER, '2025-01-02T00:00:00.000Z'),
      note('n3', DAILY_POST_REMINDER, '2025-01-03T00:00:00.000Z'),
    ]);
    conforms(notificationListResponse, (await get()).body);
    conforms(notificationListResponse, (await get('?includeCount=true&limit=2')).body);
    conforms(notificationCountResponse, (await get('/count')).body);
    conforms(notificationChangeResponse, (await request(app).post('/api/notifications/n1/read').send({})).body);
    conforms(notificationChangeResponse, (await request(app).delete('/api/notifications/n2')).body);
    conforms(notificationsReadAllResponse, (await request(app).post('/api/notifications/read-all').send({})).body);
    conforms(notificationsClearedResponse, (await request(app).delete('/api/notifications')).body);
  });
});

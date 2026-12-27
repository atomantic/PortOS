import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('../lib/fileUtils.js', () => ({
tryReadFile: vi.fn().mockResolvedValue(null),
  ensureDir: vi.fn().mockResolvedValue(),
  atomicWrite: vi.fn().mockResolvedValue(),
  readJSONFile: vi.fn(),
  PATHS: { data: '/mock/data' }
}))

vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(),
  rename: vi.fn().mockResolvedValue()
}))

vi.mock('../lib/uuid.js', () => ({
  v4: vi.fn(() => 'test-uuid-1234')
}))

import {
  getNotifications,
  getNotificationSnapshot,
  getUnreadCount,
  getCountsByType,
  addNotification,
  addNotificationOnce,
  replaceByMetadata,
  removeNotification,
  removeByMetadata,
  completeNotificationActions,
  markAsRead,
  markAllAsRead,
  clearAll,
  exists,
  invalidateCache,
  NOTIFICATION_TYPES,
  PRIORITY_LEVELS,
  notificationEvents
} from './notifications.js'
import { atomicWrite, ensureDir, readJSONFile } from '../lib/fileUtils.js'
import { adaptNotification } from './reviewActionAdapters.js'

describe('notifications', () => {
  it('requests private permissions for the notification store', async () => {
    await addNotification({ type: NOTIFICATION_TYPES.CREATIVE_COMMISSION, title: 'Private reminder' });
    expect(ensureDir).toHaveBeenCalledWith('/mock/data', { mode: 0o700 });
    expect(atomicWrite).toHaveBeenCalledWith('/mock/data/notifications.json', expect.any(Object), {
      mode: 0o600, dirMode: 0o700,
    });
  });

  const baseNotifications = {
    version: 1,
    notifications: [
      {
        id: 'n1',
        type: NOTIFICATION_TYPES.TASK_APPROVAL,
        title: 'Memory needs review',
        description: 'Classify this memory',
        priority: PRIORITY_LEVELS.MEDIUM,
        timestamp: '2025-01-02T00:00:00.000Z',
        link: '/brain/memory',
        read: false,
        metadata: { taskId: 'task-1' }
      },
      {
        id: 'n2',
        type: NOTIFICATION_TYPES.CODE_REVIEW,
        title: 'Review PR #42',
        description: 'Code review needed',
        priority: PRIORITY_LEVELS.HIGH,
        timestamp: '2025-01-01T00:00:00.000Z',
        link: '/cos/agents',
        read: true,
        metadata: { prNumber: 42 }
      },
      {
        id: 'n3',
        type: NOTIFICATION_TYPES.HEALTH_ISSUE,
        title: 'High heart rate detected',
        description: 'HR exceeded threshold',
        priority: PRIORITY_LEVELS.CRITICAL,
        timestamp: '2025-01-03T00:00:00.000Z',
        link: '/meatspace/health',
        read: false,
        metadata: {}
      }
    ]
  }

  beforeEach(() => {
    vi.clearAllMocks()
    invalidateCache()
    readJSONFile.mockResolvedValue(JSON.parse(JSON.stringify(baseNotifications)))
  })

  it('deduplicates a render proposal and never reopens its reviewed action', async () => {
    const notification = {
      type: NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL, title: 'A render to review',
      link: '/media/video?proposal=one',
      metadata: { proposalId: 'one' },
    };
    const publish = () => addNotificationOnce('proposalId', 'one', notification);
    const [first, duplicate] = await Promise.all([publish(), publish()]);
    expect(first).toEqual(duplicate);
    expect(atomicWrite).toHaveBeenCalledTimes(1);
    const action = adaptNotification(first);
    expect(action).toMatchObject({ id: 'media:one', drillTo: notification.link, required: true, operations: [{ id: 'complete' }] });
    await completeNotificationActions(n => n.id === first.id);
    expect(adaptNotification(await publish())).toBeNull();
    expect(atomicWrite).toHaveBeenCalledTimes(2);
  });

  it('publishes a standing alert replacement only after the atomic write', async () => {
    let started, finish
    const writing = new Promise(resolve => { started = resolve })
    const release = new Promise(resolve => { finish = resolve })
    atomicWrite.mockImplementationOnce(async () => { started(); await release })
    const changed = vi.fn()
    const added = vi.fn()
    const removed = vi.fn()
    notificationEvents.on('count-changed', changed)
    notificationEvents.on('added', added)
    notificationEvents.on('removed', removed)
    const result = replaceByMetadata('prNumber', 42, {
      type: NOTIFICATION_TYPES.CODE_REVIEW, title: 'Updated PR warning', metadata: { prNumber: 42 }
    })
    const subject = async () => (await getNotifications()).filter(note => note.metadata.prNumber === 42)
    try {
      await writing
      expect(await subject()).toEqual([expect.objectContaining({ id: 'n2' })])
      expect(changed).not.toHaveBeenCalled()
      finish()
      const replacement = await result
      expect(await subject()).toEqual([replacement])
      expect(await getUnreadCount()).toBe(3)
      expect(atomicWrite).toHaveBeenCalledTimes(1)
      expect(removed).toHaveBeenCalledExactlyOnceWith({ id: 'n2' })
      expect(added).toHaveBeenCalledExactlyOnceWith(replacement)
      expect(changed).toHaveBeenCalledExactlyOnceWith(3)
    } finally {
      finish()
      await result
      notificationEvents.off('count-changed', changed)
      notificationEvents.off('added', added)
      notificationEvents.off('removed', removed)
    }
  })

  it('keeps a completed source obligation as read history without projecting an action', async () => {
    await completeNotificationActions(note => note.id === 'n2')
    const saved = atomicWrite.mock.lastCall[1]
    invalidateCache()
    readJSONFile.mockResolvedValue(saved)
    const notes = await getNotifications({ includeHidden: true })
    expect(notes.find(note => note.id === 'n2')).toMatchObject({ read: true, actionCompleted: true })
    expect(notes.map(adaptNotification).filter(Boolean).map(item => item.id)).toEqual(['cos:task-1'])
    await expect(completeNotificationActions(note => note.id === 'n2')).resolves.toEqual([])
    expect(atomicWrite).toHaveBeenCalledOnce()
  })

  it('keeps a canonical obligation through read and clear, but removes it on domain completion', async () => {
    expect(adaptNotification((await getNotifications()).find(n => n.id === 'n1')).id).toBe('cos:task-1')
    await markAllAsRead()
    expect(await getUnreadCount()).toBe(0)
    expect(adaptNotification((await getNotifications()).find(n => n.id === 'n1')).id).toBe('cos:task-1')
    await clearAll()
    expect(await getNotifications()).toEqual([])
    const retained = await getNotifications({ includeHidden: true })
    expect(retained.map(adaptNotification).filter(Boolean).map(item => item.id)).toEqual(['cos:task-1', 'content:42'])
    expect(await exists(NOTIFICATION_TYPES.TASK_APPROVAL, 'taskId', 'task-1')).toBe(true)
    await removeByMetadata('taskId', 'task-1')
    expect((await getNotifications({ includeHidden: true })).map(n => n.id)).toEqual(['n2'])
  })

  it('keeps a waiting Music Video action through bell changes and retires it when the run finishes', async () => {
    const type = NOTIFICATION_TYPES.MUSIC_VIDEO_ATTENTION
    const projectId = 'project-example'
    const metadata = { projectId, runId: 'run-example', status: 'awaiting-approval' }
    const note = await replaceByMetadata('projectId', projectId, {
      type, title: 'Music video needs you', link: '/music-video/project-example/setup#mv-auto-edit', metadata
    })
    const actions = async () => (await getNotifications({ includeHidden: true, type })).map(adaptNotification).filter(Boolean)
    const expected = [expect.objectContaining({ id: 'music-video:project-example:run-example', required: true })]
    await markAsRead(note.id)
    expect(await actions()).toEqual(expected)
    await clearAll()
    expect(await getNotifications({ type })).toEqual([])
    expect(await actions()).toEqual(expected)

    const removed = vi.fn()
    notificationEvents.once('removed', removed)
    await replaceByMetadata('projectId', projectId, {
      type, title: 'Music video finished', link: '/music-video/project-example/review', metadata: { ...metadata, status: 'completed' }
    })
    expect(removed).toHaveBeenCalledWith({ id: note.id })
    expect(await actions()).toEqual([])
  })

  it('preserves a notification-only plan question through history pruning and repeated clears until its source resolves', async () => {
    const question = {
      id: 'plan-question', type: NOTIFICATION_TYPES.PLAN_QUESTION,
      title: 'Choose an example direction', description: 'An outstanding plan decision',
      timestamp: '2026-09-01T00:00:00.000Z', metadata: { agentId: 'agent-example' }
    }
    readJSONFile.mockResolvedValue({ version: 1, notifications: [question,
      ...Array.from({ length: 500 }, (_, index) => ({
        id: `history-${index}`, type: NOTIFICATION_TYPES.CREATIVE_COMMISSION,
        timestamp: '2026-09-02T00:00:00.000Z', metadata: {}
      }))
    ] })
    await addNotification({ type: NOTIFICATION_TYPES.CREATIVE_COMMISSION, title: 'New history event' })
    expect((await getNotifications()).some(item => item.id === question.id)).toBe(false)
    const actions = async () => (await getNotifications({ includeHidden: true })).map(adaptNotification).filter(Boolean)
    expect(await actions()).toEqual([expect.objectContaining({ id: 'plan:agent-example', summary: question.description })])
    await clearAll()
    await clearAll()
    await removeNotification(question.id)
    expect(await getNotifications()).toEqual([])
    expect(await actions()).toEqual([expect.objectContaining({ id: 'plan:agent-example' })])
    await removeByMetadata('agentId', 'agent-example')
    expect(await actions()).toEqual([])
  })

  describe('getNotifications', () => {
    it('should return all notifications sorted by timestamp descending', async () => {
      const notifications = await getNotifications()
      expect(notifications).toHaveLength(3)
      // Newest first
      expect(notifications[0].id).toBe('n3')
      expect(notifications[1].id).toBe('n1')
      expect(notifications[2].id).toBe('n2')
    })

    it('should filter by type', async () => {
      const notifications = await getNotifications({ type: NOTIFICATION_TYPES.CODE_REVIEW })
      expect(notifications).toHaveLength(1)
      expect(notifications[0].id).toBe('n2')
    })

    it('should filter unread only', async () => {
      const notifications = await getNotifications({ unreadOnly: true })
      expect(notifications).toHaveLength(2)
      notifications.forEach(n => expect(n.read).toBe(false))
    })

    it('should apply limit', async () => {
      const notifications = await getNotifications({ limit: 1 })
      expect(notifications).toHaveLength(1)
      expect(notifications[0].id).toBe('n3')
    })

    it('should combine filters', async () => {
      const notifications = await getNotifications({
        unreadOnly: true,
        limit: 1
      })
      expect(notifications).toHaveLength(1)
      expect(notifications[0].read).toBe(false)
    })

    it('should combine type, unreadOnly, includeHidden, and limit filters in one pass', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        notifications: [
          { id: 'h-unread', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-05T00:00:00.000Z', read: false, historyHidden: true, metadata: {} },
          { id: 'v-read', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-04T00:00:00.000Z', read: true, metadata: {} },
          { id: 'v-unread-new', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-03T00:00:00.000Z', read: false, metadata: {} },
          { id: 'v-unread-old', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T00:00:00.000Z', read: false, metadata: {} },
          { id: 'other-type', type: NOTIFICATION_TYPES.CODE_REVIEW, timestamp: '2025-01-06T00:00:00.000Z', read: false, metadata: {} }
        ]
      })
      invalidateCache()

      const visible = await getNotifications({ type: NOTIFICATION_TYPES.TASK_APPROVAL, unreadOnly: true, limit: 1 })
      expect(visible.map(n => n.id)).toEqual(['v-unread-new'])

      const withHidden = await getNotifications({
        type: NOTIFICATION_TYPES.TASK_APPROVAL,
        unreadOnly: true,
        includeHidden: true,
        limit: 2
      })
      expect(withHidden.map(n => n.id)).toEqual(['h-unread', 'v-unread-new'])
    })

    it('should sort non-UTC timezone offset and non-canonical timestamps accurately', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        notifications: [
          // 2025-01-02T00:30:00.000Z in UTC
          { id: 'offset-plus', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-02T05:30:00.000+05:00', read: false, metadata: {} },
          // 2025-01-02T01:00:00.000Z in UTC
          { id: 'canonical-mid', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-02T01:00:00.000Z', read: false, metadata: {} },
          // 2025-01-02T02:00:00.000Z in UTC
          { id: 'offset-minus', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T22:00:00-04:00', read: false, metadata: {} },
          // 2025-01-02T00:00:00.000Z without fractional seconds
          { id: 'no-ms', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-02T00:00:00Z', read: false, metadata: {} }
        ]
      })
      invalidateCache()

      const notifications = await getNotifications()
      expect(notifications.map(n => n.id)).toEqual(['offset-minus', 'canonical-mid', 'offset-plus', 'no-ms'])
    })

    it('should handle missing or invalid timestamps without throwing and preserve sort stability', async () => {
      const records = [
        { id: 'missing-a', type: NOTIFICATION_TYPES.TASK_APPROVAL, read: false, metadata: {} },
        { id: 'valid-older', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T00:00:00.000Z', read: false, metadata: {} },
        { id: 'valid-newer', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-03T00:00:00.000Z', read: false, metadata: {} },
        { id: 'invalid-ts', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: 'not-a-timestamp', read: false, metadata: {} },
        { id: 'missing-b', type: NOTIFICATION_TYPES.TASK_APPROVAL, read: false, metadata: {} }
      ]
      const expectedIds = [...records]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .map(n => n.id)
      readJSONFile.mockResolvedValue({ version: 1, notifications: records })
      invalidateCache()

      const notifications = await getNotifications()
      expect(notifications.map(n => n.id)).toEqual(expectedIds)
      expect(notifications.findIndex(n => n.id === 'valid-newer')).toBeLessThan(
        notifications.findIndex(n => n.id === 'valid-older')
      )
      expect(notifications.findIndex(n => n.id === 'missing-a')).toBeLessThan(
        notifications.findIndex(n => n.id === 'missing-b')
      )
    })

    it('should preserve legacy Date normalization for canonical-looking overflow and invalid-month ISO strings', async () => {
      const overflowRecords = [
        { id: 'mar-01', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-03-01T00:00:00.000Z', read: false, metadata: {} },
        // V8 normalizes 2025-02-30 to 2025-03-02, which is newer than 2025-03-01
        { id: 'feb-30', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-02-30T00:00:00.000Z', read: false, metadata: {} },
        { id: 'leap-feb-29', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2024-02-29T00:00:00.000Z', read: false, metadata: {} }
      ]
      const expectedOverflowIds = [...overflowRecords]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .map(n => n.id)
      readJSONFile.mockResolvedValue({ version: 1, notifications: overflowRecords })
      invalidateCache()

      const overflowResult = await getNotifications()
      expect(overflowResult.map(n => n.id)).toEqual(expectedOverflowIds)
      expect(overflowResult.map(n => n.id)).toEqual(['feb-30', 'mar-01', 'leap-feb-29'])

      const invalidMonthRecords = [
        { id: 'valid-old', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T00:00:00.000Z', read: false, metadata: {} },
        { id: 'valid-new', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-12-31T23:59:59.999Z', read: false, metadata: {} },
        { id: 'invalid-month', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-13-01T00:00:00.000Z', read: false, metadata: {} }
      ]
      const expectedInvalidMonthIds = [...invalidMonthRecords]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .map(n => n.id)
      readJSONFile.mockResolvedValue({ version: 1, notifications: invalidMonthRecords })
      invalidateCache()

      const invalidMonthResult = await getNotifications()
      expect(invalidMonthResult.map(n => n.id)).toEqual(expectedInvalidMonthIds)
      expect(invalidMonthResult[0].id).toBe('valid-new')
    })

    it('should preserve epoch coercion for null timestamps so newer rows sort ahead of null', async () => {
      const records = [
        { id: 'null-ts', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: null, read: false, metadata: {} },
        { id: 'valid-old', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T00:00:00.000Z', read: false, metadata: {} },
        { id: 'valid-new', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-06-01T00:00:00.000Z', read: false, metadata: {} }
      ]
      const expectedIds = [...records]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
        .map(n => n.id)
      readJSONFile.mockResolvedValue({ version: 1, notifications: records })
      invalidateCache()

      const notifications = await getNotifications()
      expect(notifications.map(n => n.id)).toEqual(expectedIds)
      expect(notifications.map(n => n.id)).toEqual(['valid-new', 'valid-old', 'null-ts'])
    })

    it('should not mutate or reorder the cached records array', async () => {
      const backing = [
        { id: 'old', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-01T00:00:00.000Z', read: false, metadata: {} },
        { id: 'new', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-03T00:00:00.000Z', read: false, metadata: {} },
        { id: 'mid', type: NOTIFICATION_TYPES.CODE_REVIEW, timestamp: '2025-01-02T00:00:00.000Z', read: true, metadata: {} }
      ]
      readJSONFile.mockResolvedValue({ version: 1, notifications: backing })
      invalidateCache()

      const list = await getNotifications({ limit: 2 })
      expect(list.map(n => n.id)).toEqual(['new', 'mid'])
      expect(backing.map(n => n.id)).toEqual(['old', 'new', 'mid'])

      const snapshot = await getNotificationSnapshot({ unreadOnly: true })
      expect(snapshot.notifications.map(n => n.id)).toEqual(['new', 'old'])
      expect(snapshot.count).toBe(2)
      expect(backing.map(n => n.id)).toEqual(['old', 'new', 'mid'])
    })
  })

  describe('getNotificationSnapshot', () => {
    it('should return filtered notifications alongside the total visible unread count', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        notifications: [
          { id: 'hidden-unread', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-05T00:00:00.000Z', read: false, historyHidden: true, metadata: {} },
          { id: 'vis-unread-1', type: NOTIFICATION_TYPES.TASK_APPROVAL, timestamp: '2025-01-04T00:00:00.000Z', read: false, metadata: {} },
          { id: 'vis-read', type: NOTIFICATION_TYPES.CODE_REVIEW, timestamp: '2025-01-03T00:00:00.000Z', read: true, metadata: {} },
          {
            id: 'proposal-unread',
            type: NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL,
            timestamp: '2025-01-02T00:00:00.000Z',
            read: false,
            metadata: { proposalId: 'p1', prompt: 'secret-prompt' }
          }
        ]
      })
      invalidateCache()

      const filtered = await getNotificationSnapshot({
        type: NOTIFICATION_TYPES.MIND_RENDER_PROPOSAL,
        unreadOnly: true,
        limit: 1
      })
      expect(filtered.count).toBe(2)
      expect(filtered.notifications).toHaveLength(1)
      expect(filtered.notifications[0].id).toBe('proposal-unread')
      expect(filtered.notifications[0].metadata).toEqual({ proposalId: 'p1' })

      const withHidden = await getNotificationSnapshot({ includeHidden: true, limit: 2 })
      expect(withHidden.count).toBe(2)
      expect(withHidden.notifications.map(n => n.id)).toEqual(['hidden-unread', 'vis-unread-1'])
    })
  })

  describe('getUnreadCount', () => {
    it('should count unread notifications', async () => {
      const count = await getUnreadCount()
      expect(count).toBe(2)
    })

    it('should return 0 when all read', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        notifications: [
          { id: 'n1', read: true, type: 'test' }
        ]
      })
      invalidateCache()
      const count = await getUnreadCount()
      expect(count).toBe(0)
    })
  })

  describe('getCountsByType', () => {
    it('should return counts grouped by type', async () => {
      const counts = await getCountsByType()
      expect(counts.total).toBe(3)
      expect(counts.unread).toBe(2)
      expect(counts.byType[NOTIFICATION_TYPES.TASK_APPROVAL]).toBe(1)
      expect(counts.byType[NOTIFICATION_TYPES.CODE_REVIEW]).toBe(1)
      expect(counts.byType[NOTIFICATION_TYPES.HEALTH_ISSUE]).toBe(1)
    })
  })

  describe('addNotification', () => {
    it('should add a notification with generated fields', async () => {
      const result = await addNotification({
        type: NOTIFICATION_TYPES.TASK_APPROVAL,
        title: 'New task pending',
        description: 'Review this task',
        priority: PRIORITY_LEVELS.LOW,
        link: '/cos/tasks',
        metadata: { taskId: 't1' }
      })

      expect(result.id).toBe('test-uuid-1234')
      expect(result.type).toBe(NOTIFICATION_TYPES.TASK_APPROVAL)
      expect(result.title).toBe('New task pending')
      expect(result.read).toBe(false)
      expect(result.timestamp).toBeDefined()
      expect(result.metadata.taskId).toBe('t1')
    })

    it('logs the notification id and type, never its title', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      try {
        await addNotification({
          type: NOTIFICATION_TYPES.TASK_APPROVAL,
          title: 'Private reminder words 7f3a',
          description: 'Review this task'
        })
        const printed = log.mock.calls.map(args => args.join(' ')).join('\n')
        expect(printed).toContain('Notification added')
        expect(printed).not.toContain('Private reminder words 7f3a')
      } finally {
        log.mockRestore()
      }
    })

    it('should use default priority when not specified', async () => {
      const result = await addNotification({
        type: NOTIFICATION_TYPES.CREATIVE_COMMISSION,
        title: 'Commission ready'
      })

      expect(result.priority).toBe(PRIORITY_LEVELS.MEDIUM)
    })

    it('should handle missing optional fields', async () => {
      const result = await addNotification({
        type: NOTIFICATION_TYPES.CREATIVE_COMMISSION,
        title: 'Test'
      })

      expect(result.description).toBe('')
      expect(result.link).toBeNull()
      expect(result.metadata).toEqual({})
    })

    it('keeps failed notification writes invisible to deduplicating producers', async () => {
      const type = NOTIFICATION_TYPES.YOUTUBE_COMMENT
      const notification = { type, title: 'New YouTube comment', metadata: { commentKey: 'example-key' } }
      atomicWrite.mockRejectedValueOnce(new Error('write failed'))
      await expect(addNotification(notification)).rejects.toThrow('write failed')
      await expect(exists(type, 'commentKey', 'example-key')).resolves.toBe(false)
      await addNotification(notification)
      await expect(exists(type, 'commentKey', 'example-key')).resolves.toBe(true)
    })

    it('should emit events when notification added', async () => {
      const addedSpy = vi.fn()
      const countSpy = vi.fn()
      notificationEvents.on('added', addedSpy)
      notificationEvents.on('count-changed', countSpy)

      await addNotification({
        type: NOTIFICATION_TYPES.TASK_APPROVAL,
        title: 'Test'
      })

      expect(addedSpy).toHaveBeenCalledOnce()
      expect(countSpy).toHaveBeenCalled()

      notificationEvents.off('added', addedSpy)
      notificationEvents.off('count-changed', countSpy)
    })
  })

  describe('removeNotification', () => {
    it('should remove an existing notification', async () => {
      const result = await removeNotification('n1')
      expect(result.success).toBe(true)
      expect(result.notification.id).toBe('n1')
    })

    it('should return error for non-existent notification', async () => {
      const result = await removeNotification('nonexistent')
      expect(result.success).toBe(false)
      expect(result.error).toBe('Notification not found')
    })
  })

  describe('removeByMetadata', () => {
    it('retries a failed removal against the persisted notification', async () => {
      atomicWrite.mockRejectedValueOnce(new Error('write failed'))
      await expect(removeByMetadata('taskId', 'task-1')).rejects.toThrow('write failed')
      expect(await exists(NOTIFICATION_TYPES.TASK_APPROVAL, 'taskId', 'task-1')).toBe(true)
      expect(await removeByMetadata('taskId', 'task-1')).toEqual({ success: true, removed: 1 })
      expect(atomicWrite.mock.lastCall[1].notifications.map(n => n.id)).toEqual(['n2', 'n3'])
    })

    it('should remove notifications matching metadata field/value', async () => {
      const result = await removeByMetadata('taskId', 'task-1')
      expect(result.success).toBe(true)
      expect(result.removed).toBe(1)
    })

    it('should return 0 removed when no matches', async () => {
      const result = await removeByMetadata('taskId', 'nonexistent')
      expect(result.success).toBe(true)
      expect(result.removed).toBe(0)
    })

    it('should emit a removed event per id so live clients prune their list', async () => {
      const removedSpy = vi.fn()
      const countSpy = vi.fn()
      notificationEvents.on('removed', removedSpy)
      notificationEvents.on('count-changed', countSpy)

      await removeByMetadata('taskId', 'task-1')

      expect(removedSpy).toHaveBeenCalledWith({ id: 'n1' })
      expect(countSpy).toHaveBeenCalled()

      notificationEvents.off('removed', removedSpy)
      notificationEvents.off('count-changed', countSpy)
    })

    it('should not emit a removed event when nothing matches', async () => {
      const removedSpy = vi.fn()
      notificationEvents.on('removed', removedSpy)

      await removeByMetadata('taskId', 'nonexistent')

      expect(removedSpy).not.toHaveBeenCalled()
      notificationEvents.off('removed', removedSpy)
    })
  })

  describe('markAsRead', () => {
    it('should mark an unread notification as read', async () => {
      const result = await markAsRead('n1')
      expect(result.success).toBe(true)
      expect(result.notification.read).toBe(true)
    })

    it('should handle already-read notification', async () => {
      const result = await markAsRead('n2')
      expect(result.success).toBe(true)
      expect(result.notification.read).toBe(true)
    })

    it('should return error for non-existent notification', async () => {
      const result = await markAsRead('nonexistent')
      expect(result.success).toBe(false)
      expect(result.error).toBe('Notification not found')
    })
  })

  describe('markAllAsRead', () => {
    it('should mark all notifications as read', async () => {
      const result = await markAllAsRead()
      expect(result.success).toBe(true)
      expect(result.updated).toBe(2)
    })

    it('should return 0 updated when all already read', async () => {
      readJSONFile.mockResolvedValue({
        version: 1,
        notifications: [
          { id: 'n1', read: true, type: 'test' },
          { id: 'n2', read: true, type: 'test' }
        ]
      })
      invalidateCache()

      const result = await markAllAsRead()
      expect(result.success).toBe(true)
      expect(result.updated).toBe(0)
    })
  })

  describe('clearAll', () => {
    it('should remove all notifications', async () => {
      const result = await clearAll()
      expect(result.success).toBe(true)
      expect(result.cleared).toBe(3)
    })

    it('should emit cleared and count-changed events', async () => {
      const clearedSpy = vi.fn()
      const countSpy = vi.fn()
      notificationEvents.on('cleared', clearedSpy)
      notificationEvents.on('count-changed', countSpy)

      await clearAll()

      expect(clearedSpy).toHaveBeenCalledOnce()
      expect(countSpy).toHaveBeenCalledWith(0)

      notificationEvents.off('cleared', clearedSpy)
      notificationEvents.off('count-changed', countSpy)
    })
  })

  describe('exists', () => {
    it('should return true when notification of type exists', async () => {
      const result = await exists(NOTIFICATION_TYPES.TASK_APPROVAL)
      expect(result).toBe(true)
    })

    it('should return false when notification of type does not exist', async () => {
      const result = await exists(NOTIFICATION_TYPES.PLAN_QUESTION)
      expect(result).toBe(false)
    })

    it('should check metadata field/value when provided', async () => {
      const result = await exists(NOTIFICATION_TYPES.TASK_APPROVAL, 'taskId', 'task-1')
      expect(result).toBe(true)
    })

    it('should return false when metadata does not match', async () => {
      const result = await exists(NOTIFICATION_TYPES.TASK_APPROVAL, 'taskId', 'task-999')
      expect(result).toBe(false)
    })
  })

  describe('invalidateCache', () => {
    it('should force reload on next access', async () => {
      await getNotifications()
      expect(readJSONFile).toHaveBeenCalledTimes(1)

      invalidateCache()
      await getNotifications()
      expect(readJSONFile).toHaveBeenCalledTimes(2)
    })
  })
})

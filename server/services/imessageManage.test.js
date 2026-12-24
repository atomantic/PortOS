import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { createTempDataRoot } from '../lib/mockPathsDataRoot.js';

const mocks = vi.hoisted(() => ({
  root: '',
  deleteEvents: vi.fn(),
  deleteAutoTouchpoints: vi.fn(),
  purgeBridgeCache: vi.fn(),
  query: vi.fn(),
  refreshDigests: vi.fn(),
  deleteDrafts: vi.fn(),
}));
vi.mock('./messageDrafts.js', () => ({ deleteErasedOutreachDrafts: mocks.deleteDrafts }));
vi.mock('./activityDigest.js', () => ({ refreshDigestsAfterErase: mocks.refreshDigests }));

vi.mock('../lib/fileUtils.js', async (original) => ({
  ...await original(),
  dataPath: (...parts) => join(mocks.root, ...parts),
}));
vi.mock('../lib/db.js', () => ({
  ensureSchema: vi.fn(),
  withTransaction: async (work) => work({ query: mocks.query }),
}));
vi.mock('./humanActivity.js', () => ({
  deleteEvents: mocks.deleteEvents,
  listConversations: vi.fn(),
}));
vi.mock('./tribe.js', () => ({
  deleteAutoTouchpoints: mocks.deleteAutoTouchpoints,
}));
vi.mock('./messageSync.js', () => ({
  purgeBridgeCache: mocks.purgeBridgeCache,
}));
vi.mock('./imessageSync.js', () => ({
  getStatus: vi.fn(),
}));

import {
  addToBlocklist,
  encodeChatKey,
  decodeChatKey,
  blocklistKey,
  isHandleBlocked,
  filterBlockedActivityCandidates,
  filterBlockedTouchpointCandidates,
} from './imessageManage.js';

describe('imessageManage pure helpers', () => {
  describe('encodeChatKey / decodeChatKey', () => {
    it('round-trips an Apple chat GUID', () => {
      const guid = 'iMessage;-;+15551234567';
      const key = encodeChatKey(guid);
      expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeChatKey(key)).toBe(guid);
    });

    it('round-trips group chat GUIDs with special chars', () => {
      const guid = 'iMessage;+;chat1234567890';
      expect(decodeChatKey(encodeChatKey(guid))).toBe(guid);
    });

    it('maps empty chatGuid to a stable non-empty path key', () => {
      expect(encodeChatKey('')).toBe('_');
      expect(encodeChatKey(null)).toBe('_');
      expect(decodeChatKey('_')).toBe('');
      expect(decodeChatKey('')).toBeNull();
      expect(decodeChatKey(null)).toBeNull();
    });
  });

  describe('blocklistKey', () => {
    it('normalizes phone variants to E.164-ish', () => {
      expect(blocklistKey('+1 555 123 4567')).toBe('+15551234567');
      expect(blocklistKey('5551234567')).toBe('+15551234567');
      expect(blocklistKey('15551234567')).toBe('+15551234567');
    });

    it('lowercases emails', () => {
      expect(blocklistKey('Spam@Example.COM')).toBe('spam@example.com');
    });

    it('returns empty for blank handles', () => {
      expect(blocklistKey('')).toBe('');
      expect(blocklistKey(null)).toBe('');
    });
  });

  describe('isHandleBlocked / filterBlocked*', () => {
    const blocked = new Set(['+15551234567', 'spam@example.com']);

    it('matches normalized phone and email', () => {
      expect(isHandleBlocked('+1 (555) 123-4567', blocked)).toBe(true);
      expect(isHandleBlocked('spam@example.com', blocked)).toBe(true);
      expect(isHandleBlocked('+19998887777', blocked)).toBe(false);
    });

    it('filters activity candidates by metadata.handle', () => {
      const candidates = [
        { dedupeKey: 'a', metadata: { handle: '+15551234567' }, participants: [] },
        { dedupeKey: 'b', metadata: { handle: '+19998887777' }, participants: [] },
        { dedupeKey: 'c', metadata: { handle: '' }, participants: [{ phone: '+15551234567' }] },
      ];
      const { kept, skipped } = filterBlockedActivityCandidates(candidates, blocked);
      expect(skipped).toBe(2); // a by handle, c all participants blocked
      expect(kept.map((c) => c.dedupeKey)).toEqual(['b']);
    });

    it('keeps from-me / empty when no blocked participants', () => {
      const candidates = [
        { dedupeKey: 'me', metadata: { handle: '' }, participants: [{ phone: '+19998887777' }] },
      ];
      const { kept, skipped } = filterBlockedActivityCandidates(candidates, blocked);
      expect(skipped).toBe(0);
      expect(kept).toHaveLength(1);
    });

    it('filters touchpoints only when every identity is blocked', () => {
      const candidates = [
        { identities: [{ phone: '+15551234567' }], dedupeKey: 't1' },
        { identities: [{ phone: '+15551234567' }, { phone: '+19998887777' }], dedupeKey: 't2' },
      ];
      const { kept, skipped } = filterBlockedTouchpointCandidates(candidates, blocked);
      expect(skipped).toBe(1);
      expect(kept.map((c) => c.dedupeKey)).toEqual(['t2']);
    });

    it('filters participant-less from-me candidates by direct chatGuid', () => {
      const candidates = [
        { dedupeKey: 'direct', metadata: { handle: '', chatGuid: 'iMessage;-;+15551234567' }, participants: [] },
        { dedupeKey: 'group', metadata: { handle: '', chatGuid: 'iMessage;+;chat12345' }, participants: [] },
      ];
      const { kept, skipped } = filterBlockedActivityCandidates(candidates, blocked);
      expect(skipped).toBe(1);
      expect(kept.map((c) => c.dedupeKey)).toEqual(['group']);
    });

    it('is a no-op with an empty blocklist', () => {
      const candidates = [{ dedupeKey: 'x', metadata: { handle: '+15551234567' } }];
      expect(filterBlockedActivityCandidates(candidates, new Set()).kept).toHaveLength(1);
      expect(filterBlockedActivityCandidates(candidates, null).kept).toHaveLength(1);
    });
  });
});

describe('addToBlocklist purgeExisting', () => {
  beforeEach(() => {
    mocks.root = createTempDataRoot('imessage-manage-');
    mocks.query.mockReset();
    mocks.deleteEvents.mockReset().mockResolvedValue({ deleted: 0 });
    mocks.deleteAutoTouchpoints.mockReset().mockResolvedValue({ touchpoints: 0, auditRows: 0 });
    mocks.purgeBridgeCache.mockReset().mockResolvedValue(0);
  });

  afterEach(() => {
    rmSync(mocks.root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it('purges sent-only threads (metadata.handle = "") and their orphaned Tribe touchpoints', async () => {
    const sentOnlyChat = 'iMessage;-;+15551234567';
    const unrelatedChat = 'iMessage;-;+19998887777';
    mocks.query
      // 1. Incoming (handle, chatGuid) pairs — none for a sent-only thread
      .mockResolvedValueOnce({ rows: [] })
      // 2. Sent (empty handle) rows
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'sent-1',
            participants: [{ phone: '+15551234567' }],
            metadata: { handle: '', chatGuid: sentOnlyChat },
          },
          {
            id: 'sent-unrelated',
            participants: [{ phone: '+19998887777' }],
            metadata: { handle: '', chatGuid: unrelatedChat },
          },
        ],
      })
      // 3. Remaining chats after deletion — sentOnlyChat is now empty
      .mockResolvedValueOnce({ rows: [] });
    mocks.deleteEvents.mockResolvedValueOnce({ deleted: 1 });
    mocks.deleteAutoTouchpoints.mockResolvedValueOnce({ touchpoints: 2, auditRows: 2 });

    const result = await addToBlocklist(['+1 (555) 123-4567'], { purgeExisting: true });
    expect(result).toMatchObject({
      handles: ['+15551234567'],
      added: ['+15551234567'],
      purged: 1,
      touchpoints: 2,
    });
    expect(mocks.deleteEvents).toHaveBeenCalledExactlyOnceWith({
      source: 'imessage',
      ids: ['sent-1'],
      client: { query: mocks.query },
    });
    expect(mocks.deleteAutoTouchpoints).toHaveBeenCalledExactlyOnceWith({
      dedupePrefix: `imsg:${sentOnlyChat}:`,
      client: { query: mocks.query },
    });
  });

  it('purges sent-only direct threads matched via chatGuid even when participants is empty', async () => {
    const directChat = 'SMS;-;+15551234567';
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'sent-direct', participants: [], metadata: { handle: '', chatGuid: directChat } },
          { id: 'sent-group-empty', participants: [], metadata: { handle: '', chatGuid: 'iMessage;+;chat999' } },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    mocks.deleteEvents.mockResolvedValueOnce({ deleted: 1 });
    mocks.deleteAutoTouchpoints.mockResolvedValueOnce({ touchpoints: 1, auditRows: 1 });

    const result = await addToBlocklist(['555-123-4567'], { purgeExisting: true });
    expect(result).toMatchObject({ purged: 1, touchpoints: 1 });
    expect(mocks.deleteEvents).toHaveBeenCalledExactlyOnceWith({
      source: 'imessage',
      ids: ['sent-direct'],
      client: { query: mocks.query },
    });
    expect(mocks.deleteAutoTouchpoints).toHaveBeenCalledExactlyOnceWith({
      dedupePrefix: `imsg:${directChat}:`,
      client: { query: mocks.query },
    });
  });

  it('purges mixed incoming and outgoing threads without touching unrelated handles or active group touchpoints', async () => {
    const soloChat = 'iMessage;-;blocked@example.com';
    const groupChat = 'iMessage;+;chat123';
    const otherChat = 'iMessage;-;clean@example.com';
    mocks.query
      .mockResolvedValueOnce({
        rows: [
          { handle: 'Blocked@Example.com', chat_guid: soloChat },
          { handle: 'Blocked@Example.com', chat_guid: groupChat },
          { handle: 'clean@example.com', chat_guid: groupChat },
          { handle: 'clean@example.com', chat_guid: otherChat },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'solo-sent',
            participants: [{ email: 'blocked@example.com' }],
            metadata: { handle: '', chatGuid: soloChat },
          },
          {
            id: 'group-sent',
            participants: [{ email: 'blocked@example.com' }, { email: 'clean@example.com' }],
            metadata: { handle: '', chatGuid: groupChat },
          },
          {
            id: 'other-sent',
            participants: [{ email: 'clean@example.com' }],
            metadata: { handle: '', chatGuid: otherChat },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ chat_guid: groupChat }] });
    mocks.deleteEvents
      .mockResolvedValueOnce({ deleted: 2, days: ['2026-07-04', '2026-07-05'] }) // incoming rows for Blocked@Example.com
      .mockResolvedValueOnce({ deleted: 1, days: ['2026-07-05', '2026-07-06'] }); // solo-sent
    mocks.deleteAutoTouchpoints.mockResolvedValueOnce({ touchpoints: 1, auditRows: 1 });

    const result = await addToBlocklist(['blocked@example.com'], { purgeExisting: true });
    expect(result).toMatchObject({ purged: 3, touchpoints: 1 });
    expect(mocks.refreshDigests).toHaveBeenCalledExactlyOnceWith(['2026-07-04', '2026-07-05', '2026-07-06']);
    expect(mocks.deleteDrafts).toHaveBeenCalledTimes(1);
    expect(mocks.deleteEvents).toHaveBeenNthCalledWith(1, {
      source: 'imessage',
      handle: 'Blocked@Example.com',
      client: { query: mocks.query },
    });
    expect(mocks.deleteEvents).toHaveBeenNthCalledWith(2, {
      source: 'imessage',
      ids: ['solo-sent'],
      client: { query: mocks.query },
    });
    expect(mocks.deleteAutoTouchpoints).toHaveBeenCalledExactlyOnceWith({
      dedupePrefix: `imsg:${soloChat}:`,
      client: { query: mocks.query },
    });
  });

  it('does not purge sent-only threads belonging to a different previously-blocked handle', async () => {
    await addToBlocklist(['prior@example.com']); // blocked without purging
    mocks.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'prior-sent',
            participants: [{ email: 'prior@example.com' }],
            metadata: { handle: '', chatGuid: 'iMessage;-;prior@example.com' },
          },
        ],
      });

    const result = await addToBlocklist(['fresh@example.com'], { purgeExisting: true });
    expect(result).toMatchObject({ purged: 0, touchpoints: 0 });
    expect(mocks.deleteEvents).not.toHaveBeenCalled();
    expect(mocks.deleteAutoTouchpoints).not.toHaveBeenCalled();
  });
});

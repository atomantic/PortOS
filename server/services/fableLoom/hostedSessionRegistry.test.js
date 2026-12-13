import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasShutdownHook } from '../../lib/lifecycle/shutdownHooks.js';
import {
  _getInternalSession,
  _resetHostedSessions,
  activeSessions,
  beginHostedSessionCreation,
  endHostedSession,
  sanitizeHostedSession,
  revokeAllHostedSessions,
  revokeHostedSessionsByOwner,
  sweepExpiredHostedSessions,
  verifyHostedHostToken,
  verifyHostedToken,
} from './hostedSessionRegistry.js';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const seedSession = (overrides = {}) => {
  const id = overrides.id || 'session-1';
  const session = {
    id,
    loomId: 'loom-1',
    episodeId: 'ep-1',
    universeId: null,
    ownerSessionId: 'owner-1',
    hashedToken: sha256('audience-secret'),
    hashedHostToken: sha256('host-secret'),
    status: 'active',
    audioTarget: 'host',
    currentNodeId: 'node-1',
    playbackPhase: 'hold',
    activeHoldIndex: 0,
    turnPhase: 'idle',
    transcript: [],
    recentTts: [],
    hostSocketId: null,
    audienceSocketId: null,
    activeTurn: null,
    pendingSpeech: null,
    sceneGeneration: 0,
    switchingEpisode: false,
    episodeSwitchGeneration: 0,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
  activeSessions.set(id, session);
  return session;
};

const getHostedSession = (id) => sanitizeHostedSession(_getInternalSession(id));

describe('fableLoom hostedSessionRegistry', () => {
  afterEach(() => {
    _resetHostedSessions();
  });

  it('stays a lightweight leaf with no voice, media, or loom service imports', () => {
    const source = readFileSync(new URL('./hostedSessionRegistry.js', import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
    expect(specifiers).toEqual([
      'node:crypto',
      '../../lib/lifecycle/shutdownHooks.js',
      '../../lib/fableLoom/fableLoomPlayback.js',
    ]);
    expect(hasShutdownHook('hostedSession:stop')).toBe(true);
  });

  it('verifies audience and host tokens independently and rejects expired sessions', () => {
    seedSession();
    expect(verifyHostedToken('session-1', 'audience-secret')).toBe(true);
    expect(verifyHostedToken('session-1', 'host-secret')).toBe(false);
    expect(verifyHostedHostToken('session-1', 'host-secret')).toBe(true);
    expect(verifyHostedHostToken('session-1', 'audience-secret')).toBe(false);

    activeSessions.get('session-1').expiresAt = new Date(Date.now() - 1000).toISOString();
    expect(verifyHostedToken('session-1', 'audience-secret')).toBe(false);
    expect(_getInternalSession('session-1')).toBeNull();
    expect(activeSessions.get('session-1').status).toBe('ended');
  });

  it('blocks in-flight and future creations when revoked globally or by owner', () => {
    seedSession({ id: 'session-a', ownerSessionId: 'owner-a' });
    seedSession({ id: 'session-b', ownerSessionId: 'owner-b' });

    const pendingA = beginHostedSessionCreation('owner-a');
    const pendingB = beginHostedSessionCreation('owner-b');
    expect(pendingA.revoked).toBe(false);
    expect(pendingB.revoked).toBe(false);

    expect(revokeHostedSessionsByOwner(['owner-a'])).toBe(1);
    expect(pendingA.isRevoked()).toBe(true);
    expect(pendingB.isRevoked()).toBe(false);
    expect(activeSessions.has('session-a')).toBe(false);
    expect(activeSessions.has('session-b')).toBe(true);
    expect(beginHostedSessionCreation('owner-a').revoked).toBe(true);

    revokeAllHostedSessions();
    expect(pendingB.isRevoked()).toBe(true);
    expect(activeSessions.size).toBe(0);

    pendingA.finish();
    pendingB.finish();
  });

  it('sweeps expired sessions and aborts in-flight turns with cleared timers', () => {
    const abort = vi.fn();
    const timer = setTimeout(() => {}, 60_000);
    seedSession({
      id: 'session-expired',
      expiresAt: new Date(Date.now() - 1000).toISOString(),
      activeTurn: { id: 'turn-1', abortController: { abort } },
      pendingSpeech: { turnId: 'turn-1', timer },
    });
    seedSession({ id: 'session-live' });

    expect(sweepExpiredHostedSessions()).toBe(1);
    expect(abort).toHaveBeenCalledWith('expired');
    expect(activeSessions.has('session-expired')).toBe(false);
    expect(activeSessions.has('session-live')).toBe(true);

    endHostedSession('session-live');
    expect(activeSessions.size).toBe(0);
  });
});

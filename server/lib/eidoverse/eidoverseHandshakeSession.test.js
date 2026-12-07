import { describe, expect, it } from 'vitest';
import { connectedEidoverseSessions, eidoverseSessionFromHandshake } from './eidoverseHandshakeSession.js';
import { PEER_SOCKET_ROOM } from '../socketAudience.js';

const sid = 'a'.repeat(64);
const other = 'b'.repeat(64);
const handshake = (headers) => ({ headers: { host: 'portos.example:5555', origin: 'https://portos.example:5555', ...headers } });

describe('Eidoverse session from a Socket.IO handshake', () => {
  it('reads a well-formed same-origin ew_sess cookie', () => {
    expect(eidoverseSessionFromHandshake(handshake({ cookie: `x=1; ew_sess=${sid}` }))).toBe(sid);
    expect(eidoverseSessionFromHandshake(handshake({ 'sec-fetch-site': 'same-origin', cookie: `ew_sess=${sid}` }))).toBe(sid);
  });

  it.each([
    ['a cross-site fetch', { 'sec-fetch-site': 'cross-site', cookie: `ew_sess=${sid}` }],
    ['a sibling site', { 'sec-fetch-site': 'same-site', cookie: `ew_sess=${sid}` }],
    ['a foreign Origin', { origin: 'https://attacker.example', cookie: `ew_sess=${sid}` }],
    ['a malformed session', { cookie: 'ew_sess=not-a-session' }],
    ['no cookie', {}],
  ])('ignores %s', (_label, headers) => {
    expect(eidoverseSessionFromHandshake(handshake(headers))).toBeNull();
  });

  it('collects distinct operator sessions and skips peer relay sockets', () => {
    const socket = (cookie, rooms = []) => ({ handshake: handshake({ cookie }), rooms: new Set(rooms) });
    const io = { of: () => ({ sockets: new Map([
      ['1', socket(`ew_sess=${sid}`)],
      ['2', socket(`ew_sess=${sid}`)],
      ['3', socket(`ew_sess=${other}`, [PEER_SOCKET_ROOM])],
      ['4', socket('')],
    ]) }) };
    expect(connectedEidoverseSessions(io)).toEqual([sid]);
    expect(connectedEidoverseSessions(null)).toEqual([]);
  });
});

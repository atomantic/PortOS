/**
 * Live peer relay policy: the `peerCos` room must never receive private-security,
 * machine-local or Privacy-Vault runs, while operators on `cos` still see everything.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const records = vi.hoisted(() => ({ byId: new Map() }));
vi.mock('../cos/cosAgentRecord.js', () => ({
  getAgentRecord: vi.fn(async id => records.byId.get(id) ?? null),
}));

import { getAgentRecord } from '../cos/cosAgentRecord.js';
import { cosEvents } from '../cos/cosEvents.js';
import { setupCosBridge } from './cosBridge.js';

const agent = (id, metadata = {}) => ({ id, status: 'running', metadata });
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('cosBridge peer relay', () => {
  let sent;
  let peerCount;
  beforeEach(() => {
    cosEvents.removeAllListeners();
    records.byId.clear();
    vi.mocked(getAgentRecord).mockClear();
    sent = [];
    peerCount = 1;
    setupCosBridge({
      broadcast: (room, event, data) => sent.push({ room, event, data }),
      broadcastEach: () => {},
      size: (room) => (room === 'peerCos' ? peerCount : 0),
    });
  });
  const peerEvents = () => sent.filter(entry => entry.room === 'peerCos');

  it('relays ordinary agents and their output to peers unchanged', async () => {
    records.byId.set('a1', agent('a1'));
    cosEvents.emit('agent:spawned', agent('a1'));
    cosEvents.emit('agent:output', { agentId: 'a1', line: 'hello' });
    await settle();
    expect(peerEvents().map(entry => entry.event)).toEqual(['cos:agent:spawned', 'cos:agent:output']);
  });

  it('keeps host paths out of peer rows, in values and keys, but not out of operator rows', async () => {
    const metadata = { taskDescription: 'task', workspacePath: '/example/HOST-a', cleanupOutcomes: { '/example/HOST-b': { status: 'removed' } } };
    cosEvents.emit('agent:updated', agent('a1', metadata));
    await settle();
    expect(peerEvents()[0].data.metadata).toEqual({ taskDescription: 'task', cleanupOutcomes: {} });
    expect(sent.find(entry => entry.room === 'cos').data.metadata).toEqual(metadata);
  });

  it.each([
    ['private security', { analysisType: 'private-security-assessment' }],
    ['machine local', { machineLocal: true }],
    ['privacy vault', { machineLocal: true, taskDescription: 'uses vault' }],
  ])('keeps %s agents and output off the peer room but on the operator room', async (_name, metadata) => {
    records.byId.set('p1', agent('p1', metadata));
    cosEvents.emit('agent:spawned', agent('p1', metadata));
    cosEvents.emit('agent:updated', agent('p1', metadata));
    cosEvents.emit('agent:output', { agentId: 'p1', line: 'secret' });
    cosEvents.emit('agent:completed', agent('p1', metadata));
    await settle();
    expect(peerEvents()).toEqual([]);
    expect(sent.filter(entry => entry.room === 'cos').map(entry => entry.event))
      .toEqual(['cos:agent:spawned', 'cos:agent:updated', 'cos:agent:output', 'cos:agent:completed']);
  });

  it('looks up an unseen agent for output and fails closed when it is unknown', async () => {
    records.byId.set('late', agent('late', { machineLocal: true }));
    cosEvents.emit('agent:output', { agentId: 'late', line: 'x' });
    cosEvents.emit('agent:output', { agentId: 'missing', line: 'y' });
    await settle();
    expect(peerEvents()).toEqual([]);
  });

  it('skips peer visibility lookups when no peerCos subscribers are connected', async () => {
    peerCount = 0;
    records.byId.set('a1', agent('a1'));
    cosEvents.emit('agent:output', { agentId: 'a1', line: 'hello' });
    await settle();
    expect(getAgentRecord).not.toHaveBeenCalled();
    expect(peerEvents()).toEqual([]);
    expect(sent.filter(entry => entry.room === 'cos').map(entry => entry.event)).toEqual(['cos:agent:output']);
  });
});

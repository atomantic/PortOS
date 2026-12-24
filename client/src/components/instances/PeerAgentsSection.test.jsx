import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';

const socketStub = vi.hoisted(() => {
  const handlers = new Map();
  return {
    connected: true,
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => {
      for (const handler of [...(handlers.get(event) || [])]) handler(payload);
    },
    reset: () => handlers.clear(),
  };
});

const cardRenderCounts = vi.hoisted(() => new Map());

vi.mock('../../services/socket', () => ({ default: socketStub }));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: vi.fn() }));
vi.mock('../../services/apiAgents.js', async (importOriginal) => {
  const api = await importOriginal();
  return Object.fromEntries(Object.keys(api).map(name => [name, vi.fn(async () => ({}))]));
});
vi.mock('../cos/tabs/AgentCardHeader.jsx', () => ({
  default: ({ agent }) => {
    cardRenderCounts.set(agent.id, (cardRenderCounts.get(agent.id) || 0) + 1);
    return <div data-testid={`header-${agent.id}`}>{agent.id}</div>;
  },
}));

import PeerAgentsSection from './PeerAgentsSection';

const makePeerAgent = (id) => ({
  id,
  taskId: `task-${id}`,
  status: 'running',
  startedAt: '2026-12-22T10:00:00.000Z',
  metadata: { taskDescription: `Remote work for ${id}`, taskType: 'user' },
});

describe('PeerAgentsSection live output isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    socketStub.reset();
    cardRenderCounts.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches 100 streaming output lines at 100ms intervals and triggers zero re-renders on 7 idle sibling AgentCards', () => {
    const peerId = 'peer-1';
    const agents = Array.from({ length: 8 }, (_, i) => makePeerAgent(`remote-agent-${i}`));

    render(
      <MemoryRouter>
        <PeerAgentsSection peerId={peerId} peerName="Build Peer" />
      </MemoryRouter>,
    );

    act(() => {
      socketStub.receive('instances:peer:agents:updated', { peerId, agents });
    });

    expect(screen.getByText('Active Agents (8)')).toBeInTheDocument();
    for (const agent of agents) {
      expect(cardRenderCounts.get(agent.id)).toBe(1);
    }

    // Stream 100 output lines to remote-agent-0 in 5 bursts of 20 lines across 100ms windows
    // (500ms total, staying below AgentCard's 1000ms elapsed-duration wall-clock ticker).
    for (let burst = 0; burst < 5; burst += 1) {
      act(() => {
        for (let i = 0; i < 20; i += 1) {
          const lineIdx = burst * 20 + i;
          socketStub.receive('instances:peer:agent:output', {
            peerId,
            agentId: 'remote-agent-0',
            line: `stream-line-${lineIdx}`,
            timestamp: 1000 + lineIdx,
          });
        }
      });

      // Before 100ms elapses, no flush should occur.
      act(() => {
        vi.advanceTimersByTime(99);
      });
      expect(cardRenderCounts.get('remote-agent-0')).toBe(1 + burst);

      // At 100ms, the batched lines flush to remote-agent-0 only.
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(cardRenderCounts.get('remote-agent-0')).toBe(2 + burst);
    }

    // Latest streamed line is rendered on the active card.
    expect(screen.getByText('stream-line-99')).toBeInTheDocument();

    // All 7 idle sibling cards must have zero additional re-renders.
    for (let i = 1; i < 8; i += 1) {
      expect(cardRenderCounts.get(`remote-agent-${i}`)).toBe(1);
    }
  });

  it('does not re-render unchanged sibling AgentCards when a single peer agent metadata record updates', () => {
    const peerId = 'peer-1';
    const agents = Array.from({ length: 8 }, (_, i) => makePeerAgent(`remote-agent-${i}`));

    render(
      <MemoryRouter>
        <PeerAgentsSection peerId={peerId} peerName="Build Peer" />
      </MemoryRouter>,
    );

    act(() => {
      socketStub.receive('instances:peer:agents:updated', { peerId, agents });
    });

    for (const agent of agents) {
      expect(cardRenderCounts.get(agent.id)).toBe(1);
    }

    act(() => {
      socketStub.receive('instances:peer:agent:updated', {
        peerId,
        agent: { id: 'remote-agent-0', pid: 4242 },
      });
    });

    expect(cardRenderCounts.get('remote-agent-0')).toBe(2);
    for (let i = 1; i < 8; i += 1) {
      expect(cardRenderCounts.get(`remote-agent-${i}`)).toBe(1);
    }
  });

  it('caps buffered output at 200 lines per agent, evicts on completion, and clears timers on unmount', () => {
    const peerId = 'peer-1';
    const agent = makePeerAgent('remote-agent-cap');

    const { unmount } = render(
      <MemoryRouter>
        <PeerAgentsSection peerId={peerId} peerName="Build Peer" />
      </MemoryRouter>,
    );

    act(() => {
      socketStub.receive('instances:peer:agents:updated', { peerId, agents: [agent] });
    });

    // Send 240 tool lines so AgentLiveActivity's toolCount reflects the 200-line cap.
    act(() => {
      for (let i = 0; i < 240; i += 1) {
        socketStub.receive('instances:peer:agent:output', {
          peerId,
          agentId: agent.id,
          line: `🔧 tool-call-${i}`,
          timestamp: 1000 + i,
        });
      }
      vi.advanceTimersByTime(100);
    });

    expect(screen.getByText('200 tools used')).toBeInTheDocument();

    // Queue pending output and immediately complete the agent: pending timer and buffer are evicted.
    act(() => {
      socketStub.receive('instances:peer:agent:output', {
        peerId,
        agentId: agent.id,
        line: '🔧 after-complete',
        timestamp: 2000,
      });
      socketStub.receive('instances:peer:agent:completed', {
        peerId,
        agent: { id: agent.id },
      });
    });

    expect(screen.queryByTestId(`header-${agent.id}`)).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // Queue output while still mounted, then unmount: store.destroy() must cancel pending timers.
    act(() => {
      socketStub.receive('instances:peer:agent:output', {
        peerId,
        agentId: 'remote-agent-unmount',
        line: 'pending-on-unmount',
        timestamp: 3000,
      });
    });
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

import { act, render, renderHook, screen } from '@testing-library/react';
import { useState } from 'react';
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

const relayBankCalls = vi.hoisted(() => []);

vi.mock('../../hooks/useSocket', () => ({ useSocket: () => socketStub }));
vi.mock('../../hooks/useSocketSubscription', () => ({ useSocketSubscription: vi.fn() }));
vi.mock('../../hooks/useMounted', () => ({ default: () => ({ current: true }) }));
vi.mock('../../hooks/useAssignableInstances', () => ({
  default: () => ({ instances: [{ instanceId: 'self', isSelf: true }], error: null }),
}));
vi.mock('../../services/socket', () => ({ default: socketStub }));
vi.mock('../../services/apiAgents.js', async (importOriginal) => {
  const api = await importOriginal();
  return Object.fromEntries(Object.keys(api).map(name => [name, vi.fn(async () => ({}))]));
});
vi.mock('../../services/apiProviders.js', () => ({ getProviders: vi.fn(async () => ({})) }));
vi.mock('../../services/apiApps.js', () => ({ getApps: vi.fn(async () => ({})) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('../ThemeContext', () => ({
  useThemeContext: () => ({ theme: { mode: 'night' } }),
}));
vi.mock('../greebles', () => ({
  GreebleRelayBank: (props) => {
    relayBankCalls.push(props);
    return <div data-testid="relay-bank" data-slots={JSON.stringify(props.slots)} />;
  },
}));

import {
  CosLiveStoreProvider,
  createCosLiveStore,
  useAgentHasLiveOutput,
  useAgentLiveOutput,
  useAgentsLiveOutputPresence,
  useCosEventLogs,
} from './cosLiveStore';
import EventLog from './EventLog';
import TerminalCoSPanel from './TerminalCoSPanel';
import AgentsPanel from './dashboard/AgentsPanel';
import AgentCard from './tabs/AgentCard';
import useCosPageData from './useCosPageData';

const makeRunningAgent = (id, taskId = `task-${id}`) => ({
  id,
  taskId,
  status: 'running',
  startedAt: '2026-12-22T10:00:00.000Z',
  metadata: { taskDescription: `Work for ${id}`, taskType: 'user' },
});

describe('cosLiveStore core behavior', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    socketStub.reset();
    relayBankCalls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('batches stdout lines on a 100ms timer, caps at 500 lines per agent, and evicts on completion', () => {
    const store = createCosLiveStore();
    const agent1Listener = vi.fn();
    const agent2Listener = vi.fn();
    const presence1Listener = vi.fn();

    const unsub1 = store.subscribeAgentOutput('agent-1', agent1Listener);
    const unsub2 = store.subscribeAgentOutput('agent-2', agent2Listener);
    const unsubPresence = store.subscribeAgentPresence('agent-1', presence1Listener);

    store.initAgentOutput('agent-1');
    expect(store.getAgentOutput('agent-1')).toEqual([]);
    expect(store.hasAgentOutput('agent-1')).toBe(false);
    expect(agent1Listener).toHaveBeenCalledTimes(1);
    expect(presence1Listener).toHaveBeenCalledTimes(0);

    for (let i = 0; i < 300; i += 1) {
      store.queueAgentOutput('agent-1', `line-${i}`, 1000 + i);
    }
    vi.advanceTimersByTime(99);
    expect(agent1Listener).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    expect(agent1Listener).toHaveBeenCalledTimes(2);
    expect(agent2Listener).toHaveBeenCalledTimes(0);
    expect(presence1Listener).toHaveBeenCalledTimes(1);
    expect(store.hasAgentOutput('agent-1')).toBe(true);
    expect(store.getAgentOutput('agent-1')).toHaveLength(300);

    // Second burst exceeds 500-line cap; presence stays true so presence listener does NOT fire again.
    for (let i = 300; i < 600; i += 1) {
      store.queueAgentOutput('agent-1', `line-${i}`, 1000 + i);
    }
    vi.advanceTimersByTime(100);
    expect(agent1Listener).toHaveBeenCalledTimes(3);
    expect(presence1Listener).toHaveBeenCalledTimes(1);
    const retained = store.getAgentOutput('agent-1');
    expect(retained).toHaveLength(500);
    expect(retained[0].line).toBe('line-100');
    expect(retained[499].line).toBe('line-599');

    // Pending output + completion evicts both pending queue and stored buffer.
    store.queueAgentOutput('agent-1', 'after-complete');
    store.evictAgentOutput('agent-1');
    vi.advanceTimersByTime(100);
    expect(store.hasAgentBuffer('agent-1')).toBe(false);
    expect(store.getAgentOutput('agent-1')).toBeUndefined();
    expect(store.hasAgentOutput('agent-1')).toBe(false);
    expect(presence1Listener).toHaveBeenCalledTimes(2);

    unsub1();
    unsub2();
    unsubPresence();
    store.destroy();
  });

  it('caps eventLogs at 20 entries and releases timers and listeners on destroy', () => {
    const store = createCosLiveStore();
    const logListener = vi.fn();
    store.subscribeEventLogs(logListener);

    for (let i = 0; i < 25; i += 1) {
      store.appendEventLog({ level: 'info', message: `log-${i}`, timestamp: 1000 + i });
    }
    expect(logListener).toHaveBeenCalledTimes(25);
    expect(store.getEventLogs()).toHaveLength(20);
    expect(store.getEventLogs()[0].message).toBe('log-5');
    expect(store.getEventLogs()[19].message).toBe('log-24');

    store.queueAgentOutput('agent-1', 'pending-before-destroy');
    expect(vi.getTimerCount()).toBe(1);
    store.destroy();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.getEventLogs()).toEqual([]);
    expect(store.getAgentOutput('agent-1')).toBeUndefined();

    // Post-destroy writes do not notify cleared listeners.
    store.appendEventLog({ level: 'info', message: 'after-destroy', timestamp: 2000 });
    expect(logListener).toHaveBeenCalledTimes(25);
  });

  it('supports explicit fallback prop overrides on hooks without subscribing to store updates', () => {
    const store = createCosLiveStore();
    const wrapper = ({ children }) => <CosLiveStoreProvider store={store}>{children}</CosLiveStoreProvider>;
    const explicitOutput = [{ line: 'override-line' }];
    const explicitLogs = [{ level: 'info', message: 'override-log', timestamp: 1000 }];

    let outputRenders = 0;
    let presenceRenders = 0;
    let logsRenders = 0;

    const { result: outputResult } = renderHook(() => {
      outputRenders += 1;
      return useAgentLiveOutput('agent-1', explicitOutput);
    }, { wrapper });
    const { result: presenceResult } = renderHook(() => {
      presenceRenders += 1;
      return useAgentHasLiveOutput('agent-1', explicitOutput);
    }, { wrapper });
    const { result: logsResult } = renderHook(() => {
      logsRenders += 1;
      return useCosEventLogs(explicitLogs);
    }, { wrapper });

    expect(outputResult.current).toBe(explicitOutput);
    expect(presenceResult.current).toBe(true);
    expect(logsResult.current).toBe(explicitLogs);

    act(() => {
      store.queueAgentOutput('agent-1', 'store-line');
      vi.advanceTimersByTime(100);
      store.appendEventLog({ level: 'info', message: 'store-log', timestamp: 2000 });
    });

    expect(outputRenders).toBe(1);
    expect(presenceRenders).toBe(1);
    expect(logsRenders).toBe(1);
    store.destroy();
  });

  it('respects a custom maxOutputLines cap when provided', () => {
    const store = createCosLiveStore({ maxOutputLines: 200 });
    for (let i = 0; i < 250; i += 1) {
      store.queueAgentOutput('peer-agent-1', `line-${i}`, 1000 + i);
    }
    vi.advanceTimersByTime(100);
    const retained = store.getAgentOutput('peer-agent-1');
    expect(retained).toHaveLength(200);
    expect(retained[0].line).toBe('line-50');
    expect(retained[199].line).toBe('line-249');
    store.destroy();
  });
});

describe('Chief of Staff render isolation regressions', () => {
  beforeEach(() => {
    socketStub.reset();
    relayBankCalls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers zero re-renders of page root, sibling panels, unrelated tasks, and other AgentCards on 100ms stdout flushes', async () => {
    const counts = {
      shell: 0,
      cosAgentPanel: 0,
      dashboardTab: 0,
      decisionsPanel: 0,
      queuePanel: 0,
      mindPanel: 0,
      todayPanel: 0,
      tasksTab: 0,
      agentsTab: 0,
      taskItems: new Map(),
      agentCards: new Map(),
    };

    function SiblingPanel({ name }) {
      counts[name] += 1;
      return <div data-testid={name} />;
    }

    function FakeTaskItem({ id }) {
      counts.taskItems.set(id, (counts.taskItems.get(id) || 0) + 1);
      return <div data-testid={`task-${id}`} />;
    }

    function TrackedAgentCard({ agent }) {
      counts.agentCards.set(agent.id, (counts.agentCards.get(agent.id) || 0) + 1);
      return <AgentCard agent={agent} providers={[]} />;
    }

    const agents = [makeRunningAgent('agent-1'), makeRunningAgent('agent-2')];
    const tasks = ['task-1', 'task-2', 'task-3'];

    function PageHarness() {
      counts.shell += 1;
      const cos = useCosPageData({ activeTab: 'dashboard', selectedTask: null });
      // Regression guard: liveOutputs and eventLogs must never return to root cos state.
      expect(cos).not.toHaveProperty('liveOutputs');
      expect(cos).not.toHaveProperty('eventLogs');

      return (
        <CosLiveStoreProvider store={cos.liveStore}>
          <MemoryRouter>
            <div data-testid="cos-agent-panel">
              {(() => { counts.cosAgentPanel += 1; return null; })()}
            </div>
            <div data-testid="dashboard-tab">
              {(() => { counts.dashboardTab += 1; return null; })()}
              <SiblingPanel name="decisionsPanel" />
              <SiblingPanel name="queuePanel" />
              <SiblingPanel name="mindPanel" />
              <SiblingPanel name="todayPanel" />
            </div>
            <div data-testid="tasks-tab">
              {(() => { counts.tasksTab += 1; return null; })()}
              {tasks.map(id => <FakeTaskItem key={id} id={id} />)}
            </div>
            <div data-testid="agents-tab">
              {(() => { counts.agentsTab += 1; return null; })()}
              {agents.map(agent => <TrackedAgentCard key={agent.id} agent={agent} />)}
            </div>
          </MemoryRouter>
        </CosLiveStoreProvider>
      );
    }

    render(<PageHarness />);
    await act(async () => {});
    vi.useFakeTimers();

    const baseline = {
      shell: counts.shell,
      cosAgentPanel: counts.cosAgentPanel,
      dashboardTab: counts.dashboardTab,
      decisionsPanel: counts.decisionsPanel,
      queuePanel: counts.queuePanel,
      mindPanel: counts.mindPanel,
      todayPanel: counts.todayPanel,
      tasksTab: counts.tasksTab,
      agentsTab: counts.agentsTab,
      taskItems: new Map(counts.taskItems),
      agent2: counts.agentCards.get('agent-2'),
    };

    // Emit 5 consecutive 100ms output flushes for agent-1 only.
    for (let tick = 1; tick <= 5; tick += 1) {
      act(() => {
        socketStub.receive('cos:agent:output', { agentId: 'agent-1', line: `tick-${tick} output` });
        vi.advanceTimersByTime(100);
      });
    }

    // agent-1 card rendered the live output; nothing else re-rendered.
    expect(screen.getByText('tick-5 output')).toBeInTheDocument();
    expect(counts.shell).toBe(baseline.shell);
    expect(counts.cosAgentPanel).toBe(baseline.cosAgentPanel);
    expect(counts.dashboardTab).toBe(baseline.dashboardTab);
    expect(counts.decisionsPanel).toBe(baseline.decisionsPanel);
    expect(counts.queuePanel).toBe(baseline.queuePanel);
    expect(counts.mindPanel).toBe(baseline.mindPanel);
    expect(counts.todayPanel).toBe(baseline.todayPanel);
    expect(counts.tasksTab).toBe(baseline.tasksTab);
    expect(counts.agentsTab).toBe(baseline.agentsTab);
    expect(counts.agentCards.get('agent-2')).toBe(baseline.agent2);
    for (const id of tasks) {
      expect(counts.taskItems.get(id)).toBe(baseline.taskItems.get(id));
    }

    // Completion clears the buffer for agent-1.
    await act(async () => {
      socketStub.receive('cos:agent:completed', { id: 'agent-1', result: { success: true } });
    });
    expect(screen.queryByText('tick-5 output')).not.toBeInTheDocument();
  });

  it('re-renders only EventLog and the log section of TerminalCoSPanel on cos:log without a statusMessage change', async () => {
    const counts = {
      shell: 0,
      cosAgentPanel: 0,
      eventLogWrapper: 0,
      terminalShell: 0,
    };

    function TrackedTerminalWrapper({ statusMessage }) {
      counts.terminalShell += 1;
      return (
        <TerminalCoSPanel
          state="coding"
          speaking={false}
          statusMessage={statusMessage}
          running
          onStart={vi.fn()}
          onStop={vi.fn()}
          stats={{}}
        />
      );
    }

    function LogHarness() {
      counts.shell += 1;
      const cos = useCosPageData({ activeTab: 'agents', selectedTask: null });
      return (
        <CosLiveStoreProvider store={cos.liveStore}>
          <div>
            {(() => { counts.cosAgentPanel += 1; return null; })()}
            <EventLog />
            <TrackedTerminalWrapper statusMessage={cos.statusMessage} />
          </div>
        </CosLiveStoreProvider>
      );
    }

    render(<LogHarness />);
    await act(async () => {});

    const baseline = { ...counts };

    // Emit cos:log events without a message change (no statusMessage update).
    act(() => {
      socketStub.receive('cos:log', { level: 'info', timestamp: 1700000000000 });
      socketStub.receive('cos:log', { level: 'debug', timestamp: 1700000001000 });
    });

    expect(counts.shell).toBe(baseline.shell);
    expect(counts.cosAgentPanel).toBe(baseline.cosAgentPanel);
    expect(counts.terminalShell).toBe(baseline.terminalShell);

    // Emit a cos:log with a message twice: the second identical message must not re-render shell/panel.
    act(() => {
      socketStub.receive('cos:log', { level: 'info', message: 'Steady daemon heartbeat', timestamp: 1700000002000 });
    });
    expect(screen.getAllByText('Steady daemon heartbeat').length).toBeGreaterThanOrEqual(2);

    const afterFirstMessage = { ...counts };
    act(() => {
      socketStub.receive('cos:log', { level: 'info', message: 'Steady daemon heartbeat', timestamp: 1700000003000 });
    });

    expect(counts.shell).toBe(afterFirstMessage.shell);
    expect(counts.cosAgentPanel).toBe(afterFirstMessage.cosAgentPanel);
    expect(counts.terminalShell).toBe(afterFirstMessage.terminalShell);
  });

  it('switches AgentsPanel GreebleRelayBank slot tone from accent to success on first line without re-rendering on subsequent lines', () => {
    vi.useFakeTimers();
    const store = createCosLiveStore();
    const agents = [makeRunningAgent('agent-1'), makeRunningAgent('agent-2')];
    let panelRenders = 0;

    function TrackedAgentsPanel() {
      panelRenders += 1;
      return (
        <AgentsPanel
          agents={agents}
          agentsLoaded
          agentsError={null}
          onRetryAgents={vi.fn()}
          providers={[]}
          providersLoaded
          apps={[]}
          durations={null}
          maxAgents={4}
          onRefresh={vi.fn()}
        />
      );
    }

    render(
      <CosLiveStoreProvider store={store}>
        <MemoryRouter>
          <TrackedAgentsPanel />
        </MemoryRouter>
      </CosLiveStoreProvider>,
    );

    const initialPanelRenders = panelRenders;
    const initialRelayCalls = relayBankCalls.length;
    expect(relayBankCalls.at(-1).slots[0].tone).toBe('accent');
    expect(relayBankCalls.at(-1).slots[1].tone).toBe('accent');

    // First line transitions slot 0 from accent -> success.
    act(() => {
      store.queueAgentOutput('agent-1', 'first line');
      vi.advanceTimersByTime(100);
    });

    expect(panelRenders).toBe(initialPanelRenders);
    expect(relayBankCalls.length).toBe(initialRelayCalls + 1);
    expect(relayBankCalls.at(-1).slots[0].tone).toBe('success');
    expect(relayBankCalls.at(-1).slots[1].tone).toBe('accent');

    // Subsequent lines trigger zero re-renders of AgentsPanel or GreebleRelayBank.
    const relayCallsAfterFirstLine = relayBankCalls.length;
    for (let i = 2; i <= 10; i += 1) {
      act(() => {
        store.queueAgentOutput('agent-1', `line-${i}`);
        vi.advanceTimersByTime(100);
      });
    }

    expect(panelRenders).toBe(initialPanelRenders);
    expect(relayBankCalls.length).toBe(relayCallsAfterFirstLine);
    store.destroy();
  });
});

describe('before-and-after render-count benchmark (50 stdout events, 4 active agents, 20 tasks)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('records render-count reduction from root liveOutputs state to isolated external store', () => {
    const activeAgents = Array.from({ length: 4 }, (_, i) => `agent-${i + 1}`);
    const taskIds = Array.from({ length: 20 }, (_, i) => `task-${i + 1}`);
    const siblingPanels = ['DecisionsPanel', 'QueuePanel', 'MindPanel', 'TodayPanel'];

    // --- BEFORE: root useState({ liveOutputs }) prop-drilled across page shell ---
    const beforeCounts = { shell: 0, panel: 0, siblings: 0, tasks: 0, agents: 0 };
    let pushBeforeOutput = null;

    function BeforeRootStateHarness() {
      beforeCounts.shell += 1;
      const [liveOutputs, setLiveOutputs] = useState({});
      pushBeforeOutput = (agentId, line) => {
        setLiveOutputs(prev => ({
          ...prev,
          [agentId]: (prev[agentId] || []).concat([{ line, timestamp: Date.now() }]).slice(-500),
        }));
      };

      const CosPanel = () => { beforeCounts.panel += 1; return <div />; };
      const Sibling = () => { beforeCounts.siblings += 1; return <div />; };
      const TaskRow = () => { beforeCounts.tasks += 1; return <div />; };
      const Card = ({ id }) => {
        beforeCounts.agents += 1;
        return <div>{(liveOutputs[id] || []).at(-1)?.line || ''}</div>;
      };

      return (
        <div>
          <CosPanel />
          {siblingPanels.map(name => <Sibling key={name} />)}
          {taskIds.map(id => <TaskRow key={id} />)}
          {activeAgents.map(id => <Card key={id} id={id} />)}
        </div>
      );
    }

    const beforeView = render(<BeforeRootStateHarness />);
    const beforeStart = { ...beforeCounts };

    for (let i = 0; i < 50; i += 1) {
      const target = activeAgents[i % activeAgents.length];
      act(() => {
        pushBeforeOutput(target, `stdout-${i}`);
      });
    }
    const beforeDelta = {
      shell: beforeCounts.shell - beforeStart.shell,
      panel: beforeCounts.panel - beforeStart.panel,
      siblings: beforeCounts.siblings - beforeStart.siblings,
      tasks: beforeCounts.tasks - beforeStart.tasks,
      agents: beforeCounts.agents - beforeStart.agents,
    };
    const beforeTotal = Object.values(beforeDelta).reduce((sum, n) => sum + n, 0);
    beforeView.unmount();

    // --- AFTER: isolated cosLiveStore with per-agent useSyncExternalStore ---
    const afterCounts = { shell: 0, panel: 0, siblings: 0, tasks: 0, agents: 0, relay: 0 };
    const store = createCosLiveStore();

    function AfterCosPanel() { afterCounts.panel += 1; return <div />; }
    function AfterSibling() { afterCounts.siblings += 1; return <div />; }
    function AfterTaskRow() { afterCounts.tasks += 1; return <div />; }
    function AfterRelay({ ids }) {
      afterCounts.relay += 1;
      useAgentsLiveOutputPresence(ids);
      return <div />;
    }
    function AfterCard({ id }) {
      afterCounts.agents += 1;
      const lines = useAgentLiveOutput(id);
      return <div>{lines?.at(-1)?.line || ''}</div>;
    }
    function AfterExternalStoreHarness() {
      afterCounts.shell += 1;
      return (
        <CosLiveStoreProvider store={store}>
          <AfterCosPanel />
          <AfterRelay ids={activeAgents} />
          {siblingPanels.map(name => <AfterSibling key={name} />)}
          {taskIds.map(id => <AfterTaskRow key={id} />)}
          {activeAgents.map(id => <AfterCard key={id} id={id} />)}
        </CosLiveStoreProvider>
      );
    }

    const afterView = render(<AfterExternalStoreHarness />);
    const afterStart = { ...afterCounts };

    // Simulate 50 stdout events arriving across 100ms flush ticks (1 event per 100ms tick).
    for (let i = 0; i < 50; i += 1) {
      const target = activeAgents[i % activeAgents.length];
      act(() => {
        store.queueAgentOutput(target, `stdout-${i}`);
        vi.advanceTimersByTime(100);
      });
    }

    const afterDelta = {
      shell: afterCounts.shell - afterStart.shell,
      panel: afterCounts.panel - afterStart.panel,
      siblings: afterCounts.siblings - afterStart.siblings,
      tasks: afterCounts.tasks - afterStart.tasks,
      agents: afterCounts.agents - afterStart.agents,
      relay: afterCounts.relay - afterStart.relay,
    };
    const afterTotal = Object.values(afterDelta).reduce((sum, n) => sum + n, 0);

    // Log benchmark metrics for test output visibility.
    console.log(
      `📊 CoS render benchmark (50 stdout flushes, 4 agents, 20 tasks): before=${beforeTotal} (${JSON.stringify(beforeDelta)}) -> after=${afterTotal} (${JSON.stringify(afterDelta)})`
    );

    // Before: 50 flushes * (1 shell + 1 panel + 4 siblings + 20 tasks + 4 agents) = 1500 renders.
    expect(beforeTotal).toBe(1500);
    // After: 0 shell, 0 panel, 0 siblings, 0 tasks, 50 targeted agent renders, 4 first-line relay transitions = 54 renders.
    expect(afterDelta.shell).toBe(0);
    expect(afterDelta.panel).toBe(0);
    expect(afterDelta.siblings).toBe(0);
    expect(afterDelta.tasks).toBe(0);
    expect(afterDelta.agents).toBe(50);
    expect(afterDelta.relay).toBe(4);
    expect(afterTotal).toBe(54);
    expect(afterTotal).toBeLessThan(beforeTotal * 0.05);

    afterView.unmount();
    store.destroy();
  });
});

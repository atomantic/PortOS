import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerRunnerSockets } from './runnerSockets.js';

function connectSocket({ agents = [] } = {}) {
  const handlers = {};
  const socket = { id: 'socket-1', disconnect: vi.fn(), use: vi.fn(), on: (event, handler) => { handlers[event] = handler; } };
  let onConnection;
  const io = { on: (event, handler) => { if (event === 'connection') onConnection = handler; } };
  const activeAgents = new Map(agents.map(agent => [agent.id, agent]));
  const armForceKill = vi.fn();
  const killProcessTree = vi.fn();
  registerRunnerSockets({ io, activeAgents, lifecycle: { isStopping: () => false }, armForceKill, killProcessTree });
  onConnection(socket);
  return { handlers, armForceKill, killProcessTree };
}

const tuiAgent = (overrides = {}) => ({
  id: 'agent-1', kind: 'tui', sessionId: 'session-1', promptSubmitted: false,
  process: { write: vi.fn(), resize: vi.fn() },
  ...overrides,
});

// What Socket.IO can hand a listener when a peer sends no object: nothing, a primitive, an array, or an ack function.
const MALFORMED_PAYLOADS = [undefined, null, 'session-1', 42, ['session-1'], () => {}];

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe('runner TUI socket handlers', () => {
  it.each(MALFORMED_PAYLOADS)('ignores a malformed %s payload on every TUI event without throwing', async (payload) => {
    const agent = tuiAgent();
    const { handlers, armForceKill, killProcessTree } = connectSocket({ agents: [agent] });

    for (const event of ['tui:input', 'tui:resize', 'tui:kill']) {
      await expect(Promise.resolve().then(() => handlers[event](payload)), event).resolves.toBeUndefined();
    }

    expect(agent.process.write).not.toHaveBeenCalled();
    expect(agent.process.resize).not.toHaveBeenCalled();
    expect(killProcessTree).not.toHaveBeenCalled();
    expect(armForceKill).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    ['tui:input', { sessionId: 'session-1' }],
    ['tui:input', { sessionId: 'session-1', data: 7 }],
    ['tui:input', { data: 'x' }],
    ['tui:resize', { sessionId: 'session-1', cols: 80 }],
    ['tui:resize', { sessionId: 'session-1', cols: 0, rows: 24 }],
    ['tui:resize', { sessionId: 'session-1', cols: 80.5, rows: 24 }],
    ['tui:kill', { sessionId: 'session-1', signal: 'SIGHUP' }],
    ['tui:kill', { signal: 'SIGTERM' }],
  ])('refuses a %s payload with an invalid field', async (event, payload) => {
    const agent = tuiAgent();
    const { handlers, killProcessTree } = connectSocket({ agents: [agent] });
    await handlers[event](payload);
    expect(agent.process.write).not.toHaveBeenCalled();
    expect(agent.process.resize).not.toHaveBeenCalled();
    expect(killProcessTree).not.toHaveBeenCalled();
  });

  it('still relays valid input, resize and kill to the matching TUI session', async () => {
    const agent = tuiAgent();
    const { handlers, armForceKill, killProcessTree } = connectSocket({ agents: [agent] });

    handlers['tui:input']({ sessionId: 'session-1', data: '\r', promptSubmission: true });
    expect(agent.process.write).toHaveBeenCalledWith('\r');
    expect(agent.promptSubmitted).toBe(true);

    handlers['tui:resize']({ sessionId: 'session-1', cols: 120, rows: 40 });
    expect(agent.process.resize).toHaveBeenCalledWith(120, 40);

    await handlers['tui:kill']({ sessionId: 'session-1' });
    expect(killProcessTree).toHaveBeenCalledWith(agent.process, 'SIGTERM');
    expect(armForceKill).toHaveBeenCalledWith('agent-1', agent, { dropState: true });

    await handlers['tui:kill']({ sessionId: 'session-1', signal: 'SIGKILL' });
    expect(killProcessTree).toHaveBeenLastCalledWith(agent.process, 'SIGKILL');
  });

  it('writes input that does not set the prompt-submission flag without marking the prompt submitted', () => {
    const agent = tuiAgent();
    const { handlers } = connectSocket({ agents: [agent] });
    handlers['tui:input']({ sessionId: 'session-1', data: '\r', promptSubmission: 'yes' });
    expect(agent.process.write).toHaveBeenCalledWith('\r');
    expect(agent.promptSubmitted).toBe(false);
  });
});

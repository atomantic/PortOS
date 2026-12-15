import { afterEach, beforeEach, vi } from 'vitest';

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: (event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    },
    off: (event, handler) => handlers.get(event)?.delete(handler),
    emit: vi.fn(),
    receive: (event, payload) => handlers.get(event)?.forEach(handler => handler(payload)),
  };
});

vi.mock('../../../services/socket', () => ({ default: socket }));

vi.mock('../../../services/apiBrain.js', () => ({
  normalizeBrainScanReportPath: path => path,
}));

vi.mock('../../../services/apiAgents.js', () => ({
  submitCosAgentFeedback: vi.fn(),
  sendCosAgentBtw: vi.fn(),
  getCosAgent: vi.fn(),
  getCosAgentPrompt: vi.fn(),
  getCosAgentStats: vi.fn(() => new Promise(() => {})),
  addCosTask: vi.fn(),
  hydrateCosAgentDescription: vi.fn(async (a) => a),
}));

vi.mock('../../../services/apiSkills.js', () => ({
  draftSkillFromRun: vi.fn(),
  previewRunSkill: vi.fn(),
  enableRunSkill: vi.fn(),
}));

vi.mock('../../ui/Toast');

const copyToClipboard = vi.fn();

vi.mock('../../../lib/clipboard', () => ({
  copyToClipboard: (...args) => copyToClipboard(...args),
}));

const agent = {
  id: 'agent-example',
  taskId: 'task-example',
  status: 'completed',
  startedAt: '2026-07-13T09:00:00.000Z',
  completedAt: '2026-07-13T10:00:00.000Z',
  metadata: { taskDescription: 'Example task', taskType: 'user' },
  result: { success: true, duration: 3600000 },
};

function installTestHooks() {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
}

export {
  agent,
  copyToClipboard,
  installTestHooks,
  socket,
};

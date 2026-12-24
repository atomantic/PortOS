import { vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import MindTab from './MindTab';

// Shared mocks for the MindTab.*.test suites. Importing this module registers
// the module mocks, so each suite imports it first, before any mocked module.

const api = vi.hoisted(() => ({
  getPersistentMind: vi.fn(),
  sendPersistentMindMessage: vi.fn(),
  uploadPersistentMindAttachment: vi.fn(),
  deletePersistentMindAttachment: vi.fn(),
  addPersistentMindAnnotation: vi.fn(),
  wakePersistentMind: vi.fn(),
  startPersistentMind: vi.fn(),
  pausePersistentMind: vi.fn(),
  resumePersistentMind: vi.fn(),
  stopPersistentMind: vi.fn(),
  acknowledgePersistentMindEvent: vi.fn(),
  promotePersistentMindEvent: vi.fn(),
  getProviders: vi.fn(),
  updateCosConfig: vi.fn(),
  getPersistentMindContext: vi.fn(),
  getPersistentMindReflection: vi.fn(),
  getPersistentMindMaintainer: vi.fn().mockResolvedValue({
    role: { schemaVersion: 1, enabled: false, appIds: [], intervalMinutes: 60 },
    apps: [], availableApps: [], prerequisites: [], instructions: '',
  }),
  getPersistentMindTools: vi.fn(),
  getMindRecipes: vi.fn().mockResolvedValue({ recipes: [] }),
  getPersistentMindRuntime: vi.fn(),
  getPersistentMindVisibility: vi.fn(),
  createPersistentMindMemory: vi.fn(),
  cleanupPersistentMind: vi.fn(),
}));

const socket = vi.hoisted(() => {
  const handlers = new Map();
  return {
    on: vi.fn((event, handler) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(handler);
    }),
    off: vi.fn((event, handler) => handlers.get(event)?.delete(handler)),
    emit: vi.fn(),
    emitServer: (event, data) => handlers.get(event)?.forEach(handler => handler(data)),
    reset: () => handlers.clear(),
  };
});

const localLlm = vi.hoisted(() => ({
  getLocalLlmStatus: vi.fn(),
  getToolUseModels: vi.fn(),
  getLocalPersistentMindSetup: vi.fn(),
  applyLocalPersistentMindSetup: vi.fn(),
}));

vi.mock('../../../services/apiAgents.js', () => ({
  getPersistentMind: api.getPersistentMind,
  sendPersistentMindMessage: api.sendPersistentMindMessage,
  uploadPersistentMindAttachment: api.uploadPersistentMindAttachment,
  deletePersistentMindAttachment: api.deletePersistentMindAttachment,
  addPersistentMindAnnotation: api.addPersistentMindAnnotation,
  wakePersistentMind: api.wakePersistentMind,
  startPersistentMind: api.startPersistentMind,
  pausePersistentMind: api.pausePersistentMind,
  resumePersistentMind: api.resumePersistentMind,
  stopPersistentMind: api.stopPersistentMind,
  acknowledgePersistentMindEvent: api.acknowledgePersistentMindEvent,
  promotePersistentMindEvent: api.promotePersistentMindEvent,
  updateCosConfig: api.updateCosConfig,
  getPersistentMindContext: api.getPersistentMindContext,
  getPersistentMindReflection: api.getPersistentMindReflection,
  getPersistentMindMaintainer: api.getPersistentMindMaintainer,
  getPersistentMindTools: api.getPersistentMindTools,
  getMindRecipes: api.getMindRecipes,
  getPersistentMindRuntime: api.getPersistentMindRuntime,
  getPersistentMindVisibility: api.getPersistentMindVisibility,
  createPersistentMindMemory: api.createPersistentMindMemory,
  cleanupPersistentMind: api.cleanupPersistentMind,
}));

vi.mock('../../../services/apiProviders.js', () => ({ getProviders: api.getProviders }));

vi.mock('../../../services/apiLocalLlm', () => localLlm);

vi.mock('../../../hooks/useSocket', () => ({ useSocket: () => socket }));

vi.mock('../../../services/socket', () => ({ default: socket }));

const event = (overrides = {}) => ({
  eventId: 'mind-message:message-1',
  kind: 'mind.message.accepted',
  mindId: 'cos-persistent-mind',
  turnId: null,
  sequence: 1,
  at: '2026-08-26T12:00:00.000Z',
  data: { displayText: 'Review the next bounded slice.' },
  ...overrides,
});

const response = (overrides = {}) => ({
  limits: { message: 8000, annotation: 8000, playbook: 6000, identity: 4000, instructions: 12000, memory: 10240 },
  events: [event()],
  cursor: '1:mind-message:message-1',
  gap: false,
  hasMore: false,
  truncated: false,
  snapshot: {},
  state: { enabled: true, started: true, status: 'waiting', pauseReason: null },
  profile: { enabled: true, providerId: 'demo', model: 'demo-model', effectiveModel: 'demo-model', ready: true, effort: 'high', thinkingInterface: 'text', wakeIntervalMinutes: 30 },
  capabilities: { schemaVersion: 3, createTasks: false, manageMind: false, readPortos: false, writePortos: false },
  autonomyMode: 'execute',
  ...overrides,
});

const renderTab = (path = '/cos/mind') => render(
  <MemoryRouter initialEntries={[path]}>
    <MindTab />
  </MemoryRouter>
);

export {
  api,
  socket,
  localLlm,
  event,
  response,
  renderTab,
};

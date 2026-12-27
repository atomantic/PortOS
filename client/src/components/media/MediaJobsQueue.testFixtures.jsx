import { vi } from 'vitest';

// Shared mocks for the MediaJobsQueue.{cancel,retry,video} suites. Importing this module
// registers the module mocks, so each suite imports it first, before any mocked module.

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));

vi.mock('../ui/Toast', () => ({ default: toast }));

const getVideoGenModelContext = vi.fn();

const getTopazJobStatus = vi.fn();

const cancelTopazRemoteJob = vi.fn();

const recoverTopazJob = vi.fn();

vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoGenModelContext: (...a) => getVideoGenModelContext(...a),
  getVideoHistoryItem: vi.fn(async () => ({ filename: 'source.mp4' })),
  getTopazJobStatus: (...a) => getTopazJobStatus(...a),
  cancelTopazRemoteJob: (...a) => cancelTopazRemoteJob(...a),
  recoverTopazJob: (...a) => recoverTopazJob(...a),
  listLorasFull: (...a) => listLorasFull(...a),
  listImageModels: (...a) => listImageModels(...a),
}));

const listLorasFull = vi.fn();

const listImageModels = vi.fn();

const getGpuQuietHours = vi.fn();

const getInstanceFeatures = vi.fn(async () => ({ features: [] }));

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => getInstanceFeatures(...args),
}));

vi.mock('../../services/apiSystem.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({})),
  getGpuQuietHours: (...args) => getGpuQuietHours(...args),
}));

const socketHandlers = vi.hoisted(() => new Map());

const socketEmit = vi.hoisted(() => vi.fn());

vi.mock('../../services/socket', () => ({
  default: {
    emit: socketEmit,
    on: (event, handler) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(handler);
    },
    off: (event, handler) => socketHandlers.get(event)?.delete(handler),
  },
}));

const emitSocket = (event, payload) => {
  for (const handler of socketHandlers.get(event) ?? []) handler(payload);
};

export {
  toast,
  getVideoGenModelContext,
  getTopazJobStatus,
  cancelTopazRemoteJob,
  recoverTopazJob,
  listLorasFull,
  listImageModels,
  getGpuQuietHours,
  getInstanceFeatures,
  socketHandlers,
  socketEmit,
  emitSocket,
};

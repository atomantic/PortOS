import { vi } from 'vitest';

// These suites test the real instances.js implementation: cancel the global
// vitest.setup.js mock so the real getPeers (and all other exports) are used.
// The global mock stubs getPeers → [] to prevent live peer fan-out in tests
// that create records; here the suites mock instances.js's own dependencies
// (fileUtils, asyncMutex, etc.) to make the real code deterministic.
vi.unmock('./instances.js');

const { ensureDirMock, atomicWriteMock } = vi.hoisted(() => ({
  ensureDirMock: vi.fn().mockResolvedValue(undefined),
  atomicWriteMock: vi.fn().mockResolvedValue(undefined),
}));

// Mock dependencies before importing the module
vi.mock('node:fs/promises', () => ({
  writeFile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  chmod: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../lib/fileCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  ensureDir: ensureDirMock,
  atomicWrite: atomicWriteMock,
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  tryReadFile: vi.fn().mockResolvedValue(null),
  dataPath: (name) => `/mock/data/${name}`,
  readJSONFile: vi.fn(),
  ensureDir: ensureDirMock,
  atomicWrite: atomicWriteMock,
  PATHS: { data: '/mock/data' }
}));

vi.mock('../lib/asyncMutex.js', () => ({
  createMutex: () => (fn) => fn()
}));

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn() } }));

// HTTPS must use the same per-test transport as HTTP, after real host admission.
vi.mock('../lib/httpClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  insecureFetch: () => (...args) => fetch(...args)
}));

vi.mock('./instanceEvents.js', () => ({
  instanceEvents: {
    emit: vi.fn()
  }
}));

vi.mock('./peer/peerSocketRelay.js', () => ({
  connectToPeer: vi.fn(),
  disconnectFromPeer: vi.fn()
}));

vi.mock('./tailcatPeer.js', () => ({
  stopForwardForPeer: vi.fn().mockResolvedValue(undefined),
  listTailcatForwards: vi.fn().mockResolvedValue([]),
  attachTailcatForwardsToPeers: async (peers) => peers,
  attachTailcatForwardToPeer: async (peer) => peer,
}));

vi.mock('../lib/ports.js', () => ({
  DEFAULT_PEER_PORT: 5555
}));

vi.mock('../lib/tailscale.js', () => ({
  getTailscaleStatus: vi.fn()
}));

export { ensureDirMock, atomicWriteMock };

import { afterAll, beforeEach, describe, it, vi } from 'vitest';
import { expectAuthorizedWorkflows, expectRemoteRefusal } from '../test/helpers/hostControlTestHarness.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-code-review-host-control-') }));
afterAll(cleanupTempDataRoots);

// Reviewer-identity and defaults reads probe forge hosts and local CLIs, so they
// are operator reads under the code-review mount (#23947). The real router sits
// behind the real auth and host-control gates; the review service is doubled so a
// refused request provably reaches no forge lookup or CLI probe.
const auth = vi.hoisted(() => ({ enabled: false }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...await importOriginal(), isAuthEnabled: vi.fn(async () => auth.enabled),
}));
vi.mock('../services/settings.js', async () => {
  const { EventEmitter } = await import('node:events');
  return { settingsEvents: new EventEmitter(), getSettings: vi.fn(async () => ({})) };
});
vi.mock('../services/codeReview.js', () => ({
  runLocalCodeReview: vi.fn(),
  getCodeReviewDefaults: vi.fn(async () => ({ reviewers: [], usernames: [] })),
  getReviewerCliInstalled: vi.fn(async () => ({})),
  getProviderReviewCapability: vi.fn(async () => ({ unsupported: {}, capable: new Set() })),
  withoutResolvedUnsupportedFaults: vi.fn((faults) => faults),
  reportReviewerFailure: vi.fn(),
  reportReviewerSuccess: vi.fn(),
}));
vi.mock('../services/github/github.js', () => ({ execGh: vi.fn(async () => '{}') }));

const codeReviewSvc = await import('../services/codeReview.js');
const { default: codeReviewRoutes } = await import('../routes/codeReview.js');

const mounts = [['/api/code-review', codeReviewRoutes]];

beforeEach(() => {
  vi.clearAllMocks();
  auth.enabled = false;
});

describe('code-review operator reads behind the host-control gate (#23947)', () => {
  it('still serves defaults and reviewer identities to a local operator and a delegated agent session', async () => {
    await expectAuthorizedWorkflows({ auth, mounts, workflows: [
      ['get', '/api/code-review/defaults', undefined, codeReviewSvc.getReviewerCliInstalled, 200],
      ['get', '/api/code-review/reviewer-identities', undefined, codeReviewSvc.getCodeReviewDefaults, 200],
    ] });
  });

  it('refuses a remote password-free caller on the defaults read before it probes local CLIs', async () => {
    await expectRemoteRefusal(mounts, ['get', '/api/code-review/defaults', undefined, codeReviewSvc.getReviewerCliInstalled]);
  });

  it('refuses a remote password-free caller on the reviewer-identity read before any forge lookup', async () => {
    await expectRemoteRefusal(mounts, ['get', '/api/code-review/reviewer-identities?host=github.example', undefined, codeReviewSvc.getCodeReviewDefaults]);
  });
});

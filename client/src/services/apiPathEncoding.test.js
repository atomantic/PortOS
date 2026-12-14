// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../components/ui/Toast');
import { getApp, updateAppTaskTypeOverride, bulkUpdateAppTaskTypeOverride } from './apiApps';
import { getGsdDocument, triggerGsdPhaseAction } from './apiGSD';
import { updateCosTaskInterval, unparkCosScheduledTask } from './apiAgents';
import { getDataCategory, deleteDataBackup } from './apiSystem';

const reserved = 'id#?%/ with space';
const encoded = encodeURIComponent(reserved);
const okJson = () => ({ ok: true, status: 200, json: async () => ({}) });

afterEach(() => vi.unstubAllGlobals());

it('encodes data category keys and backup filenames as one path segment', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await getDataCategory(reserved);
  await deleteDataBackup(reserved);

  expect(fetchMock.mock.calls[0][0]).toContain(`/data/${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/data/backups/${encoded}`);
});

it('encodes GSD project, phase, and document path segments', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await getGsdDocument(reserved, reserved);
  await triggerGsdPhaseAction(reserved, reserved, 'start');

  expect(fetchMock.mock.calls[0][0]).toContain(`/cos/gsd/projects/${encoded}/documents/${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/cos/gsd/projects/${encoded}/phases/${encoded}/action`);
});

it('encodes app IDs and task type path segments', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await getApp(reserved);
  await updateAppTaskTypeOverride(reserved, reserved, { enabled: true });
  await bulkUpdateAppTaskTypeOverride(reserved, { enabled: true });

  expect(fetchMock.mock.calls[0][0]).toContain(`/apps/${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/apps/${encoded}/task-types/${encoded}`);
  expect(fetchMock.mock.calls[2][0]).toContain(`/apps/bulk-task-type/${encoded}`);
});

it('encodes task type path segments in schedule requests', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await updateCosTaskInterval(reserved, {});
  await unparkCosScheduledTask(reserved);

  expect(fetchMock.mock.calls[0][0]).toContain(`/cos/schedule/task/${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/cos/schedule/task/${encoded}/unpark`);
});

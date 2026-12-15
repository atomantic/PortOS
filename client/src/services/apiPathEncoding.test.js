// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../components/ui/Toast');
import { getApp, updateAppTaskTypeOverride, bulkUpdateAppTaskTypeOverride } from './apiApps';
import { getGsdDocument, triggerGsdPhaseAction } from './apiGSD';
import { updateCosTaskInterval, unparkCosScheduledTask, deleteCosTask } from './apiAgents';
import { deleteVideoHostedCopy, deleteImageHostedCopy } from './apiImageVideo';
import { getRuns, getRunOutput, getRunPrompt, stopRun, deleteRun } from './apiRuns';
import { getNote } from './apiNotes';
import { getDataCategory, deleteDataBackup } from './apiSystem';

const reserved = 'id#?%&/ with space';
const encoded = encodeURIComponent(reserved);
const okJson = () => ({ ok: true, status: 200, json: async () => ({}) });
const okText = () => ({ ok: true, status: 200, text: async () => '' });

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

it('encodes run source query and run ID path segments', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(okJson())
    .mockResolvedValueOnce(okText())
    .mockResolvedValueOnce(okText())
    .mockResolvedValueOnce(okJson())
    .mockResolvedValueOnce(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await getRuns(25, 10, reserved);
  await getRunOutput(reserved);
  await getRunPrompt(reserved);
  await stopRun(reserved);
  await deleteRun(reserved);

  expect(fetchMock.mock.calls[0][0]).toContain(`/runs?limit=25&offset=10&source=${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/runs/${encoded}/output`);
  expect(fetchMock.mock.calls[2][0]).toContain(`/runs/${encoded}/prompt`);
  expect(fetchMock.mock.calls[3][0]).toContain(`/runs/${encoded}/stop`);
  expect(fetchMock.mock.calls[4][0]).toContain(`/runs/${encoded}`);
});

it('encodes provider path segments in hosted-copy delete requests', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await deleteVideoHostedCopy(reserved, reserved);
  await deleteImageHostedCopy(reserved, reserved);

  expect(fetchMock.mock.calls[0][0]).toContain(`/video-gen/history/${encoded}/hosted/${encoded}`);
  expect(fetchMock.mock.calls[1][0]).toContain(`/image-gen/${encoded}/hosted/${encoded}`);
});

it('encodes taskType query parameter in deleteCosTask', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await deleteCosTask(reserved, reserved);

  expect(fetchMock.mock.calls[0][0]).toContain(`/cos/tasks/${encoded}?type=${encoded}`);
});

it('keeps the Notes vault ID in one path segment and round-trips the note path as one query value', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);

  await getNote(reserved, reserved);

  const url = new URL(fetchMock.mock.calls[0][0], 'https://portos.test');
  expect(url.pathname).toBe(`/api/notes/vaults/${encoded}/note`);
  expect([...url.searchParams]).toEqual([['path', reserved]]);
});

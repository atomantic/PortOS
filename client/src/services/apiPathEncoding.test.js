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
import { getMessageThread } from './apiMessages';
import { getJiraBoardColumns, getJiraIssue } from './apiJira';
import { getAppleHealthMetrics, getLatestHealthMetrics } from './apiHealth';
import { getAutobiographyPrompt, getAutobiographyStories } from './apiDigitalTwin';
import { updateXSavedPost } from './apiX';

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

it('encodes Signal thread IDs and dynamic values in the five reported API modules', async () => {
  const fetchMock = vi.fn().mockResolvedValue(okJson());
  vi.stubGlobal('fetch', fetchMock);
  const signalThreadId = 'signal:group/Ab+c==';

  await getMessageThread('signal/account+1', signalThreadId);
  await getJiraIssue('jira/instance', 'PROJ/1?x#y');
  await getJiraBoardColumns('jira/instance', 'PROJ/1', 'board?1&x');
  await getAppleHealthMetrics('heart/rate?x', '2026/12/01', '2026/12/15');
  await getLatestHealthMetrics(['heart/rate', 'sleep+quality']);
  await getAutobiographyPrompt('exclude/one?two&three');
  await getAutobiographyStories('theme/one?two&three');
  await updateXSavedPost('account/one', 'remote/+/?#', {});

  const urls = fetchMock.mock.calls.map(([url]) => new URL(url, 'https://portos.test'));
  expect(urls[0].pathname).toBe(`/api/messages/thread/${encodeURIComponent('signal/account+1')}/${encodeURIComponent(signalThreadId)}`);
  expect(urls[1].pathname).toBe(`/api/jira/instances/${encodeURIComponent('jira/instance')}/issues/${encodeURIComponent('PROJ/1?x#y')}`);
  expect(urls[2].pathname).toBe(`/api/jira/instances/${encodeURIComponent('jira/instance')}/board-columns/${encodeURIComponent('PROJ/1')}`);
  expect(urls[2].searchParams.get('boardId')).toBe('board?1&x');
  expect(urls[3].pathname).toBe(`/api/health/metrics/${encodeURIComponent('heart/rate?x')}/daily`);
  expect(urls[3].searchParams.get('from')).toBe('2026/12/01');
  expect(urls[3].searchParams.get('to')).toBe('2026/12/15');
  expect(urls[4].searchParams.get('metrics')).toBe('heart/rate,sleep+quality');
  expect(urls[5].searchParams.get('exclude')).toBe('exclude/one?two&three');
  expect(urls[6].searchParams.get('theme')).toBe('theme/one?two&three');
  expect(urls[7].pathname).toBe(`/api/x/accounts/${encodeURIComponent('account/one')}/saved/${encodeURIComponent('remote/+/?#')}`);
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

let disk = null;
vi.mock('../../lib/fileUtils.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readJSONFile: vi.fn(async (_file, fallback) => (disk ? structuredClone(disk) : fallback)),
  atomicWrite: vi.fn(async (_file, data) => { disk = structuredClone(data); }),
  ensureDir: vi.fn(async () => {}),
}));
const replaceByMetadata = vi.fn().mockResolvedValue({});
const removeByMetadata = vi.fn().mockResolvedValue({ success: true, removed: 1 });
const getNotifications = vi.fn().mockResolvedValue([]);
const removeNotification = vi.fn().mockResolvedValue({ success: true });
vi.mock('../notifications.js', () => ({
  replaceByMetadata: (...a) => replaceByMetadata(...a),
  removeByMetadata: (...a) => removeByMetadata(...a),
  getNotifications: (...a) => getNotifications(...a),
  removeNotification: (...a) => removeNotification(...a),
  NOTIFICATION_TYPES: { AGENT_WARNING: 'agent_warning' },
  PRIORITY_LEVELS: { MEDIUM: 'medium' },
}));
vi.mock('../cos/cosEvents.js', () => ({ cosEvents: { emit: vi.fn() } }));

const { recordJobFailureIncident, resolveJobIncidents, acknowledgeJobIncident, listJobIncidents, cleanStaleJobIncidentNotifications } = await import('./incidents.js');

const HOUR = 3_600_000;
const t0 = Date.parse('2026-11-22T00:00:00Z');

beforeEach(() => {
  disk = null;
  replaceByMetadata.mockClear();
  removeByMetadata.mockClear();
  getNotifications.mockReset().mockResolvedValue([]);
  removeNotification.mockReset().mockResolvedValue({ success: true });
});

describe('autonomous job incident ledger', () => {
  it('notifies once for a repeating failure, reminds after the cooldown, and persists the count', async () => {
    await recordJobFailureIncident('job-a', 'boom after 3s', { job: { name: 'Briefing' }, now: t0 });
    await recordJobFailureIncident('job-a', 'boom after 8s', { now: t0 + HOUR });
    expect(replaceByMetadata).toHaveBeenCalledTimes(1);
    expect(replaceByMetadata.mock.calls[0][2].title).toContain('Briefing');

    await recordJobFailureIncident('job-a', 'boom after 1s', { now: t0 + 7 * HOUR });
    expect(replaceByMetadata).toHaveBeenCalledTimes(2);
    expect(replaceByMetadata.mock.calls[1]).toMatchObject(['incidentId', expect.any(String), { description: expect.stringContaining('3 occurrences') }]);

    const [incident] = await listJobIncidents();
    expect(incident).toMatchObject({ jobId: 'job-a', occurrenceCount: 3, state: 'alerted' });
  });

  it('a new signature alerts immediately and a green run resolves the open incidents', async () => {
    await recordJobFailureIncident('job-a', 'first problem', { now: t0 });
    await recordJobFailureIncident('job-a', 'second problem', { now: t0 + 1 });
    expect(replaceByMetadata).toHaveBeenCalledTimes(2);

    const resolved = await resolveJobIncidents('job-a', t0 + 2);
    expect(resolved).toHaveLength(2);
    expect(removeByMetadata).toHaveBeenCalledTimes(2);
    expect(await listJobIncidents({ openOnly: true })).toEqual([]);
  });

  it('acknowledge keeps the incident open but silent, and stores only a redacted excerpt', async () => {
    const { incident } = await recordJobFailureIncident('job-a', `auth failed ghp_${'b'.repeat(30)}`, { now: t0 });
    expect(incident.sampleError).toContain('[REDACTED]');
    expect(JSON.stringify(disk)).not.toContain('bbbbbbbbbb');

    const acked = await acknowledgeJobIncident(incident.id, t0 + 1);
    expect(acked.state).toBe('acknowledged');
    await recordJobFailureIncident('job-a', `auth failed ghp_${'c'.repeat(30)}`, { now: t0 + 20 * HOUR });
    expect(removeByMetadata).toHaveBeenCalledWith('incidentId', incident.id);
    expect(await acknowledgeJobIncident('missing')).toBeNull();
  });

  it('a notification failure never fails the recording', async () => {
    replaceByMetadata.mockRejectedValueOnce(new Error('disk full'));
    const result = await recordJobFailureIncident('job-a', 'boom', { now: t0 });
    expect(result.alerted).toBe(true);
    expect(await listJobIncidents()).toHaveLength(1);
  });

  it('removes legacy warnings for missing or closed incidents and keeps open incident warnings', async () => {
    const { incident } = await recordJobFailureIncident('job-a', 'boom', { now: t0 });
    await resolveJobIncidents('job-a', t0 + 1);
    // Add one still-open incident to the persisted ledger.
    await recordJobFailureIncident('job-b', 'other boom', { now: t0 + 2 });
    getNotifications.mockResolvedValue([
      { id: 'stale', metadata: { kind: 'autonomous-job-incident', incidentId: incident.id } },
      { id: 'missing', metadata: { kind: 'autonomous-job-incident', incidentId: 'missing' } },
      { id: 'open', metadata: { kind: 'autonomous-job-incident', incidentId: (await listJobIncidents({ openOnly: true })).find(row => row.jobId === 'job-b').id } },
      { id: 'unrelated', metadata: { kind: 'other' } },
    ]);
    expect(await cleanStaleJobIncidentNotifications()).toBe(2);
    expect(removeNotification.mock.calls.map(([id]) => id)).toEqual(['stale', 'missing']);
  });
});

it('promotes an existing failure to one quiet setup card and removes it after recovery', async () => {
  const error = 'Enroll the PortOS resident.';
  const { incident } = await recordJobFailureIncident('job-world', error, { now: t0 });
  const config = { remedy: 'Configure the world credential.', link: '/eidoverse' };
  await recordJobFailureIncident('job-world', error, { ...config, now: t0 + 1 });
  await recordJobFailureIncident('job-world', error, { ...config, now: t0 + 24 * HOUR });

  expect(replaceByMetadata).toHaveBeenCalledTimes(2);
  expect(replaceByMetadata).toHaveBeenLastCalledWith('incidentId', incident.id, expect.objectContaining({
    link: '/eidoverse', description: config.remedy, title: expect.stringContaining('needs setup'),
  }));
  expect(await listJobIncidents({ openOnly: true })).toEqual([
    expect.objectContaining({ id: incident.id, occurrenceCount: 1 }),
  ]);
  await acknowledgeJobIncident(incident.id, t0 + 25 * HOUR);
  const recovered = await resolveJobIncidents('job-world', t0 + 26 * HOUR);
  expect(recovered).toEqual([expect.objectContaining({ acknowledgedAt: expect.any(String), state: 'resolved' })]);
  expect(removeByMetadata).toHaveBeenCalledWith('incidentId', incident.id);
  expect(await listJobIncidents({ openOnly: true })).toEqual([]);
});

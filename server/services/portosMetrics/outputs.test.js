import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  scanArchivedAgents: vi.fn(),
  loadState: vi.fn(),
  loadConfig: vi.fn(),
  loadAllResult: vi.fn(),
  readPersistentMindHistory: vi.fn(),
  listSketchVerdicts: vi.fn(),
  listAssetStampsSince: vi.fn(),
  listCommissions: vi.fn(),
  listProjects: vi.fn(),
  listCollections: vi.fn(),
  listAnnotations: vi.fn(),
}));

vi.mock('../cos/cosArchivedAgentScan.js', () => ({ scanArchivedAgents: mocks.scanArchivedAgents }));
vi.mock('../cos/cosState.js', () => ({ loadState: mocks.loadState, loadConfig: mocks.loadConfig }));
vi.mock('../layeredIntelligenceOutcomes.js', () => ({ outcomesStore: () => ({ loadAllResult: mocks.loadAllResult }) }));
vi.mock('../agent/agentRunEventLog.js', () => ({ readPersistentMindHistory: mocks.readPersistentMindHistory }));
vi.mock('../creativeSketches/store.js', () => ({ listSketchVerdicts: mocks.listSketchVerdicts }));
vi.mock('../mediaAssetIndex/db.js', () => ({ listAssetStampsSince: mocks.listAssetStampsSince }));
vi.mock('../creativeCommissions/store.js', () => ({ listCommissions: mocks.listCommissions }));
vi.mock('../creativeDirector/local.js', () => ({ listProjects: mocks.listProjects }));
vi.mock('../mediaCollections.js', () => ({
  listCollections: mocks.listCollections,
  commissionCollectionId: (id) => `cdc-${id}`,
  itemKey: ({ kind, ref }) => `${kind}:${ref}`,
}));
vi.mock('../mediaAnnotations.js', () => ({ listAnnotations: mocks.listAnnotations }));

const {
  getOutputMetrics,
  summarizeCosAgentRuns,
  summarizeCosProposals,
  summarizeCreativeDirector,
  summarizeMediaGen,
  summarizeOutputItems,
  summarizePersistentMind,
} = await import('./outputs.js');

const now = new Date('2026-08-30T12:00:00.000Z');
const at = (day, hour = 12) => `2026-08-${String(day).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00.000Z`;
const run = (id, completedAt, extra = {}) => ({
  id, completedAt, status: 'completed', taskId: `task-${id}`, metadata: { taskType: 'user' }, ...extra,
});

describe('summarizeOutputItems', () => {
  it('counts the items produced in each window and leaves empty rates null', () => {
    expect(summarizeOutputItems([
      { producedAt: at(29), approved: true, feedbackAt: at(29, 14) },
      { producedAt: at(28), approved: false, feedbackAt: at(28, 18) },
      { producedAt: at(27), approved: null, feedbackAt: null },
      { producedAt: at(10), approved: true, feedbackAt: null },
      { producedAt: '2026-06-01T00:00:00.000Z', approved: true },
    ], now)).toEqual({
      status: 'ok',
      last7: { produced: 3, rated: 2, approvalRatePct: 50, medianFeedbackHours: 4 },
      last30: { produced: 4, rated: 3, approvalRatePct: 67, medianFeedbackHours: 4 },
    });
    expect(summarizeOutputItems([{ producedAt: at(29), approved: null }], now).last7)
      .toEqual({ produced: 1, rated: 0, approvalRatePct: null, medianFeedbackHours: null });
  });
});

describe('source summarizers', () => {
  it('counts user-task agent runs made and succeeded, never ratings', () => {
    const result = summarizeCosAgentRuns({
      archived: [
        { id: 'a', completedAt: at(29), succeeded: true },
        { id: 'old', completedAt: at(10), succeeded: true },
      ],
      live: [
        run('a', at(29), { result: { success: true }, feedback: { rating: 'negative' } }),
        run('b', at(29), { result: { success: false } }),
        run('handoff', at(29), { result: { success: false, resumed: true } }),
        run('sys-c', at(29), { taskId: 'sys-c', result: { success: true } }),
      ],
      now,
    });
    expect(result).toEqual({
      status: 'ok',
      last7: { produced: 2, succeeded: 1 },
      last30: { produced: 3, succeeded: 2 },
    });
  });

  it('treats a merged proposal as approved and ignores observed close times', () => {
    const result = summarizeCosProposals({
      records: [
        { filedAt: at(28), outcome: 'merged', outcomeAt: at(29) },
        { filedAt: at(28), outcome: 'abandoned', outcomeAt: at(30), outcomeAtSource: 'observed' },
        { filedAt: at(28), outcome: null },
      ],
      now,
    });
    expect(result.last7).toEqual({ produced: 3, rated: 2, approvalRatePct: 50, medianFeedbackHours: 24 });
  });

  it('joins owner thumbs to Mind wakes and counts each Mind sketch with its own rating', () => {
    const thumbs = (turnId, rating, hour, kind = 'wake', target = null) => ({
      kind: 'mind.annotation.accepted', turnId, at: at(29, hour), data: { outputFeedback: { kind, rating, target } },
    });
    const result = summarizePersistentMind({
      events: [
        { kind: 'mind.turn.completed', turnId: 't1', at: at(29, 0) },
        { kind: 'mind.turn.completed', turnId: 't2', at: at(29, 0) },
        thumbs('t1', 'positive', 2),
        thumbs('t1', 'negative', 9),
        // The copy of a sketch rating in the Mind's history must not count a second time.
        thumbs(null, 'positive', 4, 'research-draft', 'sketch-1'),
      ],
      sketches: [{ created_at: new Date(at(29, 0)), rating: 'good', rated_at: new Date(at(29, 4)) }],
      now,
    });
    expect(result.last7).toEqual({ produced: 3, rated: 2, approvalRatePct: 50, medianFeedbackHours: 3 });
  });

  it('gives a review verdict to the cut that existed when it was made', () => {
    const result = summarizeCreativeDirector({
      projects: [{
        videoCutHistory: [{ videoId: 'first' }],
        videoFinalCut: { videoId: 'second' },
        videoReview: {
          revisionRequests: [{ action: 'request-revision', stage: 'rough-cut', at: at(26, 14) }],
          decisions: {
            'final-cut': { action: 'approve', stage: 'final-cut', at: at(28, 16) },
            'script-shot-plan': { action: 'approve', stage: 'script-shot-plan', at: at(28, 20) },
          },
        },
      }],
      cutTimes: new Map([['video:first', at(26)], ['video:second', at(28)]]),
      now,
    });
    expect(result.last7).toEqual({ produced: 2, rated: 2, approvalRatePct: 50, medianFeedbackHours: 3 });
  });

  it('skips uploads and excluded assets and reports no rating time for media', () => {
    const result = summarizeMediaGen({
      assets: [
        { mediaKey: 'image:kept.png', createdAt: at(29) },
        { mediaKey: 'image:unrated.png', createdAt: at(29) },
        { mediaKey: 'image:upload-1.png', createdAt: at(29), upload: true },
        { mediaKey: 'video:commission', createdAt: at(29) },
      ],
      excluded: new Set(['video:commission']),
      ratings: new Map([['image:kept.png', 'good'], ['video:commission', 'bad']]),
      now,
    });
    expect(result.last7).toEqual({ produced: 2, rated: 1, approvalRatePct: 100, medianFeedbackHours: null });
  });
});

describe('getOutputMetrics', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.scanArchivedAgents.mockResolvedValue({ byId: new Map(), unreadable: 0 });
    mocks.loadState.mockResolvedValue({ agents: {} });
    mocks.loadConfig.mockResolvedValue({ persistentMindProfile: { enabled: true } });
    mocks.loadAllResult.mockResolvedValue({ records: [], failedIds: [] });
    mocks.readPersistentMindHistory.mockResolvedValue([]);
    mocks.listSketchVerdicts.mockResolvedValue([]);
    mocks.listAssetStampsSince.mockResolvedValue([
      { mediaKey: 'image:mine.png', createdAt: at(29) },
      { mediaKey: 'image:commissioned.png', createdAt: at(29) },
      { mediaKey: 'video:run-scene', createdAt: at(29) },
    ]);
    mocks.listCommissions.mockResolvedValue([{ id: 'c1', runs: [{ projectId: 'p1' }] }]);
    mocks.listProjects.mockResolvedValue([
      { id: 'p1', collectionId: 'col-1', deleted: true, treatment: { scenes: [{ renderedJobId: 'run-scene' }] } },
    ]);
    mocks.listCollections.mockResolvedValue([{ id: 'col-1', items: [{ kind: 'image', ref: 'commissioned.png' }] }]);
    mocks.listAnnotations.mockResolvedValue({ 'image:mine.png': { own: { rating: 'good' }, others: [] } });
  });

  it('keeps commission renders out of Media Gen', async () => {
    const outputs = await getOutputMetrics({ now });
    expect(outputs.mediaGen.last7).toMatchObject({ produced: 1, rated: 1, approvalRatePct: 100 });
    expect(outputs.creativeDirector.last7.produced).toBe(0);
  });

  it('marks only the failed source unavailable, including a partial read', async () => {
    mocks.loadAllResult.mockResolvedValue({ records: [], failedIds: ['bad'] });
    mocks.listAssetStampsSince.mockRejectedValue(new Error('db down'));
    const outputs = await getOutputMetrics({ now });
    expect(outputs.cosProposals).toEqual({ status: 'unavailable', reason: 'cosProposals-read-failed' });
    expect(outputs.mediaGen.status).toBe('unavailable');
    expect(outputs.creativeDirector.status).toBe('unavailable');
    expect(outputs.cosAgentRuns.status).toBe('ok');
    expect(outputs.persistentMind.status).toBe('ok');
  });

  it('reports a turned-off Mind as disabled without reading its history', async () => {
    mocks.loadConfig.mockResolvedValue({ persistentMindProfile: { enabled: false } });
    const outputs = await getOutputMetrics({ now });
    expect(outputs.persistentMind).toEqual({ status: 'disabled' });
    expect(mocks.readPersistentMindHistory).not.toHaveBeenCalled();
  });
});

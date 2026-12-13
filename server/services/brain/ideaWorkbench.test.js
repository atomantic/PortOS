import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  provider: { id: 'local', type: 'api', enabled: true, models: ['fixture'] },
  listSelectableProviders: vi.fn(), mode: vi.fn(), budget: vi.fn(), usage: vi.fn(), held: vi.fn(), claim: vi.fn(),
  updatePrompt: vi.fn(), settle: vi.fn(), run: vi.fn(), expire: vi.fn(), read: vi.fn(), queue: vi.fn(), emit: vi.fn(),
  getIdea: vi.fn(),
}));

vi.mock('../userTimezone.js', () => ({ getUserTimezone: async () => 'America/Los_Angeles' }));
vi.mock('../cos/cosState.js', () => ({ getDomainAutonomyMode: f.mode }));
vi.mock('../domainUsage.js', () => ({ getDomainBudgetStatus: f.budget, recordDomainUsage: f.usage }));
vi.mock('../../lib/maintenanceAdmission.js', () => ({ maintenance: { held: f.held, run: async (_kind, _label, fn) => fn() } }));
vi.mock('./ideaWorkbenchStore.js', () => ({
  markExpiredDrafts: f.expire, claimNightlyDraft: f.claim, updateRunningPrompt: f.updatePrompt, settleDraft: f.settle,
  readDraft: f.read, queueDraft: f.queue,
}));
vi.mock('./brainStorage.js', () => ({ getIdeaById: f.getIdea }));
vi.mock('../provider/providers.js', () => ({ getProviderById: async () => f.provider, listSelectableProviders: f.listSelectableProviders }));
vi.mock('../promptRunner.js', () => ({ runPromptThroughProvider: f.run }));
vi.mock('../reviewEvents.js', () => ({ reviewEvents: { emit: f.emit } }));
vi.mock('../reviewQueueSnapshots.js', () => ({ invalidateQueueSnapshots: () => {} }));

import { assertRevisionFits, buildIdeaDraftPrompt, checkIdeaWorkbench, queueBrainIdeaDraft, withRevisability } from './ideaWorkbench.js';

const idea = { id: 'idea-1', title: 'Quiet room', oneLiner: 'Only the clocks disagree.', notes: 'A single chair.' };
const input = { providerId: 'local', model: 'fixture', kind: 'story', direction: 'Hold the opening shot.' };
const draft = { id: 'draft-1', request: { ...input, idea }, parent_id: 'draft-0', feedback: 'Move the turn earlier.' };
const inWindow = new Date('2026-01-02T06:08:27Z');

beforeEach(() => {
  vi.resetAllMocks();
  f.provider.enabled = true;
  f.provider.models = ['fixture'];
  f.listSelectableProviders.mockResolvedValue([f.provider]);
  f.mode.mockResolvedValue('execute');
  f.budget.mockResolvedValue({ withinBudget: true });
  f.claim.mockResolvedValue(draft);
  f.updatePrompt.mockResolvedValue(true);
  f.read.mockResolvedValue({ output: 'The earlier version.' });
  f.run.mockResolvedValue({ text: '# treatment' });
  f.usage.mockResolvedValue(undefined);
  f.getIdea.mockResolvedValue(idea);
});

describe('nightly idea draft execution', () => {
  it('queues explicitly without talking to a model and rejects an unlisted model', async () => {
    await queueBrainIdeaDraft(idea.id, input);
    expect(f.queue).toHaveBeenCalledWith(idea, input);
    await expect(queueBrainIdeaDraft(idea.id, { ...input, model: 'typo' })).rejects.toMatchObject({ code: 'IDEA_DRAFT_PROVIDER' });
    expect(f.run).not.toHaveBeenCalled();
  });

  it('uses the existing Brain autonomy and budget, only during the local night window', async () => {
    await checkIdeaWorkbench(new Date('2026-01-02T22:00:00Z'));
    f.mode.mockResolvedValue('dry-run');
    await checkIdeaWorkbench(inWindow);
    f.mode.mockResolvedValue('execute');
    f.budget.mockResolvedValue({ withinBudget: false });
    await checkIdeaWorkbench(inWindow);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
  });

  it('saves the exact one-shot prompt and gives the Review Hub one result', async () => {
    await checkIdeaWorkbench(inWindow);
    expect(f.claim).toHaveBeenCalledWith('2026-01-01');
    const prompt = f.updatePrompt.mock.calls[0][1];
    expect(prompt).toContain('Creative latitude (operator policy)');
    expect(prompt).toContain('Hold the opening shot.');
    expect(prompt).toContain('The earlier version.');
    expect(prompt).toContain('Move the turn earlier.');
    expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      prompt, model: 'fixture', toolFree: true, allowFallback: false, reportFailure: false,
    }));
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(draft.id, 'ready', '# treatment');
    expect(f.emit).toHaveBeenCalledExactlyOnceWith('queue:changed');
  });

  it('leaves the creative prompt addition out of planning and research', () => {
    const plan = buildIdeaDraftPrompt({ ...draft, request: { ...draft.request, kind: 'plan' } });
    expect(plan).toContain('practical build plan');
    expect(plan).not.toContain('Creative latitude');
  });

  it('does not substitute a model removed after the operator queued it', async () => {
    f.provider.models = ['new-default'];
    await checkIdeaWorkbench(inWindow);
    expect(f.run).not.toHaveBeenCalled();
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(draft.id, 'failed', null, 'Draft provider or model is no longer available.');
  });

  it('fails an over-limit draft with its size and the limit as the stored reason', async () => {
    f.claim.mockResolvedValue({ ...draft, request: { ...draft.request, direction: 'Quiet and slow. '.repeat(5000) } });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkIdeaWorkbench(inWindow);
    expect(f.run).not.toHaveBeenCalled();
    const [, status, output, reason] = f.settle.mock.calls[0];
    expect([status, output]).toEqual(['failed', null]);
    expect(reason).toMatch(/about \d+ tokens \(\d+ characters\), over the 16000-token Workbench limit/);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('IDEA_DRAFT_OVER_LIMIT: Draft input is about'));
    expect(error).not.toHaveBeenCalled();
    log.mockRestore();
    error.mockRestore();
  });

  it('refuses a revision of an over-limit request now, naming size, limit and the steps that work', async () => {
    const huge = { ...draft, id: 'draft-9', output: null, request: { ...draft.request, direction: 'Quiet and slow. '.repeat(5000) } };
    f.read.mockResolvedValue(huge);
    await expect(assertRevisionFits('draft-9', 'Quieter.')).rejects.toMatchObject({
      status: 422, code: 'IDEA_DRAFT_OVER_LIMIT', message: expect.stringMatching(/about \d+ tokens.*16000-token.*Park this draft.*develop the idea again/),
    });
    expect(withRevisability(huge).revisable).toBe(false);
  });

  it('allows a revision that fits', async () => {
    f.read.mockResolvedValue({ ...draft, output: 'short' });
    await expect(assertRevisionFits('draft-1', 'Quieter.')).resolves.toBeUndefined();
    expect(withRevisability({ ...draft, output: 'short' }).revisable).toBe(true);
  });

  it('stores a generic reason, never the provider error text, for an unrecognized failure', async () => {
    f.run.mockRejectedValue(new Error('upstream said: request body {"secret":"sk-live"} rejected'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkIdeaWorkbench(inWindow);
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(draft.id, 'failed', null, 'The draft failed; see the server log.');
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Idea Workbench draft failed: Error: upstream said'));
    error.mockRestore();
  });

  it('stores the no-text reason when the provider returns nothing', async () => {
    f.run.mockResolvedValue({ text: '  ' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await checkIdeaWorkbench(inWindow);
    expect(f.settle).toHaveBeenCalledExactlyOnceWith(draft.id, 'failed', null, 'The draft provider returned no text.');
    error.mockRestore();
  });
});

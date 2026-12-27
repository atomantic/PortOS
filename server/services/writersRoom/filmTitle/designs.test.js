import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ run: vi.fn(), check: vi.fn(), store: vi.fn(), stopRun: vi.fn(), work: null }));
vi.mock('../../promptRunner.js', () => ({
  assertProvider: () => {},
  resolveProviderAndModel: async () => ({ provider: { id: 'example-api', name: 'Example', type: 'api' }, selectedModel: 'model-1' }),
  runPromptThroughProvider: mocks.run,
}));
vi.mock('../../runner.js', () => ({ stopRun: mocks.stopRun }));
vi.mock('../workManifest.js', () => ({ getWorkWithBody: async () => mocks.work }));
vi.mock('../drafts.js', () => ({ updateDraftShotFinishing: mocks.store }));
vi.mock('./check.js', async (original) => ({ ...await original(), checkTitleDesign: mocks.check }));

const { writersRoomEvents } = await import('../../writersRoomEvents.js');
const { titleFrameProblem } = await import('./check.js');
const { cancelTitleDesign, dismissTitleDesignFailure, listTitleDesignRuns, previewTitleDesign, startTitleDesign } = await import('./designs.js');
const { extractTitleCode } = await import('./prompt.js');

const code = 'function render(ctx, env) { ctx.fillText(env.title, 0, 0); }';
const answer = (source) => ({ text: `Here it is.\n\`\`\`js\n${source}\n\`\`\``, model: 'model-1' });
const input = { shotId: 'pier', text: 'Harbor Days', subtitle: 'A summer', startSec: 0, endSec: null, brief: 'Slow serif letters', note: '' };
const settled = () => vi.waitFor(() => expect(listTitleDesignRuns('w1').some((run) => run.status === 'running')).toBe(false));

beforeEach(() => {
  for (const mock of [mocks.run, mocks.check, mocks.store, mocks.stopRun]) mock.mockReset();
  mocks.stopRun.mockResolvedValue();
  mocks.check.mockResolvedValue(null);
  mocks.store.mockImplementation(async (_work, _draft, _shot, change) => {
    const { shots } = mocks.work.manifest.drafts[0].finishing;
    const changed = change(shots.pier, mocks.work.body);
    if (changed) shots.pier = changed;
    return Boolean(changed);
  });
  mocks.work = {
    manifest: { id: 'w1', title: 'Example Film', activeDraftVersionId: 'd1', drafts: [{ id: 'd1', finishing: { shots: { pier: { prompt: 'Fog' } } } }] },
    body: 'EXT. PIER\n\n[[SHOT pier 6s]]\nA boat drifts.\n\n[[SHOT cabin 4s]]\nA door opens.',
  };
});

describe('designing a film title', () => {
  it('sends exactly the previewed request and files the design with the words', async () => {
    mocks.run.mockResolvedValue(answer(code));
    const events = vi.fn();
    writersRoomEvents.on('film-title', events);
    const preview = await previewTitleDesign('w1', 'd1', input);
    expect(mocks.run).not.toHaveBeenCalled();
    for (const part of ['Slow serif letters', 'Harbor Days', 'A summer', 'A boat drifts.']) expect(preview.prompt).toContain(part);
    // Everything the app adds is listed under its own label.
    for (const { text } of preview.additions.filter(({ id }) => ['words', 'shot', 'craft', 'contract'].includes(id))) expect(preview.prompt).toContain(text);

    expect(await startTitleDesign('w1', 'd1', input)).toMatchObject([{ shotId: 'pier', status: 'running' }]);
    await expect(startTitleDesign('w1', 'd1', input)).rejects.toMatchObject({ status: 409 });
    await settled();
    writersRoomEvents.off('film-title', events);
    expect(mocks.run).toHaveBeenCalledTimes(1);
    expect(mocks.run.mock.calls[0][0]).toMatchObject({ prompt: preview.prompt, toolFree: true });
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier).toMatchObject({ prompt: 'Fog', textEffect: { text: 'Harbor Days', subtitle: 'A summer', design: { brief: 'Slow serif letters', versions: [{ code, model: 'model-1' }] } } });
    expect(events.mock.calls.at(-1)[0]).toEqual({ workId: 'w1', runs: [] });
  });

  it('sends a failed check back once, and keeps words edited while the agent worked', async () => {
    mocks.run.mockResolvedValueOnce(answer(`${code} // first`)).mockResolvedValueOnce(answer(code));
    mocks.check.mockResolvedValueOnce('Nothing is drawn in the middle of the title window.');
    await startTitleDesign('w1', 'd1', input);
    mocks.work.manifest.drafts[0].finishing.shots.pier = { textEffect: { text: 'Harbor Nights', font: 'serif' } };
    await settled();
    expect(mocks.run.mock.calls[1][0].prompt).toContain('Nothing is drawn in the middle');
    expect(mocks.run.mock.calls[1][0].prompt).toContain('// first');
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier).toMatchObject({ textEffect: { text: 'Harbor Nights', design: { versions: [{ code }] } } });
  });

  it('puts the words it designs for on the shot, and keeps the text settings and designs already there', async () => {
    const { shots } = mocks.work.manifest.drafts[0].finishing;
    shots.pier = { textEffect: { text: 'Harbor Days: A summer', font: 'serif', position: 'center', size: 120, startSec: 1, design: { active: 'v1', versions: [{ id: 'v1', code }] } } };
    mocks.run.mockResolvedValue(answer(`${code} // second`));
    await startTitleDesign('w1', 'd1', { shotId: 'pier', text: 'Harbor Days', subtitle: 'A summer', brief: '', note: '' });
    const { textEffect } = shots.pier;
    expect(textEffect).toMatchObject({ text: 'Harbor Days', subtitle: 'A summer', font: 'serif', size: 120, startSec: 1, design: { versions: [{ id: 'v1' }] } });
    await settled();
    expect(shots.pier.textEffect).toMatchObject({ text: 'Harbor Days', design: { versions: [{ id: 'v1' }, { code: `${code} // second` }] } });

    // The same words again write nothing until the design is ready.
    mocks.store.mockClear();
    let finish;
    mocks.run.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await startTitleDesign('w1', 'd1', { shotId: 'pier', text: 'Harbor Days', brief: '', note: 'Slower' });
    expect(await mocks.store.mock.results[0].value).toBe(false);
    finish(answer(code));
    await settled();
    expect(shots.pier.textEffect).toMatchObject({ subtitle: 'A summer', design: { versions: [{}, {}, { note: 'Slower' }] } });
  });

  it('files no design when the second answer fails too, and says why until it is dismissed', async () => {
    mocks.run.mockResolvedValue({ text: 'I cannot do that.', model: 'model-1' });
    await startTitleDesign('w1', 'd1', input);
    await settled();
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect.design).toBeUndefined();
    expect(listTitleDesignRuns('w1')).toMatchObject([{ shotId: 'pier', status: 'failed', message: expect.stringContaining('no code block') }]);
    expect(dismissTitleDesignFailure('w1', 'd1', 'pier')).toEqual([]);
  });

  it('refuses a request it could not use before any model is asked', async () => {
    const refused = (patch) => expect(startTitleDesign('w1', 'd1', { ...input, ...patch })).rejects.toThrow();
    await refused({ text: ' ' });
    await refused({ shotId: 'gone' });
    await refused({ startSec: 9 });
    await refused({ note: 'Slower' });
    await expect(startTitleDesign('w1', 'old', input)).rejects.toThrow();
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.store).not.toHaveBeenCalled();
    expect(listTitleDesignRuns('w1')).toEqual([]);
  });

  it('cancels an active run, stops the provider run, keeps controller out of run payloads, and allows immediate restart', async () => {
    let finishFirst;
    mocks.run.mockImplementationOnce(({ onRunCreated }) => {
      onRunCreated?.('prov-run-1');
      return new Promise((resolve) => { finishFirst = resolve; });
    });
    const events = vi.fn();
    writersRoomEvents.on('film-title', events);
    const active = await startTitleDesign('w1', 'd1', input);
    expect(active).toMatchObject([{ shotId: 'pier', draftId: 'd1', status: 'running', stage: 'designing' }]);
    expect(active[0]).not.toHaveProperty('controller');
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledTimes(1));

    const afterCancel = cancelTitleDesign('w1', 'd1', 'pier');
    expect(afterCancel).toEqual([]);
    expect(listTitleDesignRuns('w1')).toEqual([]);
    await vi.waitFor(() => expect(mocks.stopRun).toHaveBeenCalledWith('prov-run-1'));
    expect(events.mock.calls.at(-1)[0]).toEqual({ workId: 'w1', runs: [] });

    // Idempotent when already cancelled or absent.
    expect(cancelTitleDesign('w1', 'd1', 'pier')).toEqual([]);

    // Can start a new run immediately without 409 FILM_TITLE_RUNNING.
    mocks.run.mockResolvedValueOnce(answer(`${code} // restarted`));
    const restarted = await startTitleDesign('w1', 'd1', input);
    expect(restarted).toMatchObject([{ shotId: 'pier', status: 'running' }]);

    // Even if the cancelled provider promise resolves late, it does not interfere or record a failure.
    finishFirst(answer(`${code} // stale`));
    await settled();
    writersRoomEvents.off('film-title', events);
    expect(listTitleDesignRuns('w1')).toEqual([]);
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect.design.versions).toMatchObject([{ code: `${code} // restarted` }]);
  });

  it('passes an abort signal to checkTitleDesign and drops cancelled check without recording failure', async () => {
    mocks.run.mockResolvedValueOnce(answer(code));
    let checkSignal;
    let finishCheck;
    mocks.check.mockImplementationOnce((_effect, opts) => {
      checkSignal = opts.signal;
      return new Promise((resolve) => { finishCheck = resolve; });
    });
    await startTitleDesign('w1', 'd1', input);
    await vi.waitFor(() => expect(checkSignal).toBeDefined());
    expect(checkSignal.aborted).toBe(false);

    expect(cancelTitleDesign('w1', 'd1', 'pier')).toEqual([]);
    expect(checkSignal.aborted).toBe(true);
    finishCheck(null);
    await settled();
    expect(listTitleDesignRuns('w1')).toEqual([]);
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect.design).toBeUndefined();
  });

  it('does not write initial words if cancelled while the store callback is queued', async () => {
    let runWordsCallback;
    mocks.store.mockImplementationOnce((_work, _draft, _shot, change) => new Promise((resolve) => {
      runWordsCallback = () => {
        const { shots } = mocks.work.manifest.drafts[0].finishing;
        const changed = change(shots.pier, mocks.work.body);
        if (changed) shots.pier = changed;
        resolve(Boolean(changed));
      };
    }));

    const startPromise = startTitleDesign('w1', 'd1', input);
    await vi.waitFor(() => expect(runWordsCallback).toBeDefined());

    expect(cancelTitleDesign('w1', 'd1', 'pier')).toEqual([]);
    runWordsCallback();
    expect(await startPromise).toEqual([]);
    expect(mocks.run).not.toHaveBeenCalled();
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect).toBeUndefined();
    expect(listTitleDesignRuns('w1')).toEqual([]);
  });

  it('does not save a cancelled design if the final store callback is deferred past cancel and immediate restart', async () => {
    const applyStore = (change) => {
      const { shots } = mocks.work.manifest.drafts[0].finishing;
      const changed = change(shots.pier, mocks.work.body);
      if (changed) shots.pier = changed;
      return Boolean(changed);
    };
    let runFirstFinalCallback;
    mocks.store
      .mockImplementationOnce(async (_work, _draft, _shot, change) => applyStore(change))
      .mockImplementationOnce((_work, _draft, _shot, change) => new Promise((resolve) => {
        runFirstFinalCallback = () => resolve(applyStore(change));
      }));
    mocks.run.mockResolvedValueOnce(answer(`${code} // cancelled`));

    await startTitleDesign('w1', 'd1', input);
    await vi.waitFor(() => expect(runFirstFinalCallback).toBeDefined());

    // Cancel while the final write is still queued before its change callback executes.
    expect(cancelTitleDesign('w1', 'd1', 'pier')).toEqual([]);

    // Immediately restart a new design run.
    mocks.run.mockResolvedValueOnce(answer(`${code} // restarted`));
    const restarted = await startTitleDesign('w1', 'd1', input);
    expect(restarted).toMatchObject([{ shotId: 'pier', status: 'running' }]);

    // Now the cancelled run's deferred store callback executes; it must not mutate the shot or fail.
    runFirstFinalCallback();
    await settled();
    expect(listTitleDesignRuns('w1')).toEqual([]);
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect.design.versions).toMatchObject([{ code: `${code} // restarted` }]);
  });

  it('does not claim cancellation once the final store callback has already committed its write', async () => {
    const applyStore = (change) => {
      const { shots } = mocks.work.manifest.drafts[0].finishing;
      const changed = change(shots.pier, mocks.work.body);
      if (changed) shots.pier = changed;
      return Boolean(changed);
    };
    let finishFlush;
    mocks.store
      .mockImplementationOnce(async (_work, _draft, _shot, change) => applyStore(change))
      .mockImplementationOnce((_work, _draft, _shot, change) => {
        const saved = applyStore(change);
        return new Promise((resolve) => { finishFlush = () => resolve(saved); });
      });
    mocks.run.mockResolvedValueOnce(answer(`${code} // committed`));

    await startTitleDesign('w1', 'd1', input);
    await vi.waitFor(() => expect(finishFlush).toBeDefined());

    // Cancel arrives after change() committed, while storeFinishing is still flushing to disk.
    const duringFlush = cancelTitleDesign('w1', 'd1', 'pier');
    expect(duringFlush).toMatchObject([{ shotId: 'pier', draftId: 'd1', status: 'running' }]);
    expect(duringFlush[0]).not.toHaveProperty('committed');
    expect(duringFlush[0]).not.toHaveProperty('controller');

    finishFlush();
    await settled();
    expect(listTitleDesignRuns('w1')).toEqual([]);
    expect(mocks.work.manifest.drafts[0].finishing.shots.pier.textEffect.design.versions).toMatchObject([{ code: `${code} // committed` }]);
  });
});

it('takes the code from an answer with prose or several blocks around it', () => {
  expect(extractTitleCode(`Plan:\n\`\`\`\nbeats\n\`\`\`\n\`\`\`js\n${code}\n\`\`\`\nDone.`)).toBe(code);
  expect(extractTitleCode(code)).toBe(code);
  expect(extractTitleCode('No code today.')).toBe('');
});

it('reports what the drawn frames show is wrong', () => {
  const good = { ink: Array(16).fill(900), ms: Array(16).fill(8), unstable: null, missing: [] };
  expect(titleFrameProblem(good)).toBeNull();
  expect(titleFrameProblem({ ...good, ink: Array(16).fill(0) })).toMatch(/Nothing is drawn/);
  expect(titleFrameProblem({ ...good, missing: ['x'] })).toMatch(/x/);
  expect(titleFrameProblem({ ...good, unstable: 1.5 })).toMatch(/1\.50/);
  expect(titleFrameProblem({ ...good, ms: Array(16).fill(900) })).toMatch(/900 ms/);
});

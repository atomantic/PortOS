import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  cancelQueued, changedElsewhere, clipSpinner, draft, editButton, editShot, findChangedElsewhere, keepEditing, kodakTile, muteScore, open, openFilm,
  openPanel, openScript, openShotEditor, motionTake, panel, promptTools, pushSocket, pushWorkChanged, queueStrip, retryFailed, savedStatus, saveScript, savedWork, shotList, shotText,
  stillFailed, stillsBatch, stillsButton, stillSpinner,
} from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, listWritersRoomAnalyses, getWritersRoomAnalysis } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, listFilmStills, previewFilmStills, queueFilmStills, cancelQueuedFilmStills, retryFailedFilmStills, listFilmClips, previewFilmClips, queueFilmClips, cancelQueuedFilmClips, retryFailedFilmClips } from '../services/apiFilm.js';
import { runMediaJobNext } from '../services/apiMediaJobs.js';
import toast from '../components/ui/Toast';
import { applyFilmShotEdits } from '../../../server/lib/film/shotEdits.js';

describe('Film changes made elsewhere', () => {
  const finishing = (revision) => ({ revision, filmLook: null, shots: {} });
  const base = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'a'.repeat(64), finishing: finishing('f1') }] };
  const edited = draft.activeDraftBody.replace('A boat drifts.', 'A boat sinks.');
  const findEditedLine = () => screen.findByText('A boat sinks.');
  const typeInShot = (text) => fireEvent.change(editShot(), { target: { value: text } });
  const SAVED = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
  const rendering = (overrides) => savedWork(SAVED, overrides);

  it('queues the selected still directly from Takes & Prompt with the model and the requested shot dimensions', async () => {
    const frame = { aspect: '4:3', height: 1080, sourceAspect: '16:9', fit: 'crop' };
    const work = savedWork({ ...SAVED, finishing: { ...finishing('f1'), frame } }, {
      activeDraftBody: draft.activeDraftBody.replace('pier 4s', 'pier 1.25s').replace('A boat drifts.', '[[TAKE detail.png | Detail]]\nA boat drifts.'),
    });
    previewFilmClips.mockResolvedValueOnce({ lane: 'fal', estimateUsd: 0.28, shots: [
      { shotId: 'pier', still: 'detail.png', width: 1920, height: 1080, clipSec: 6, prompt: 'A boat drifts.', promptAdditions: [] },
    ] });
    queueFilmClips.mockResolvedValueOnce({ jobs: [{ jobId: 'new-take', shotId: 'pier' }] });
    await openFilm(work, '/film/example/shot/pier');
    const dock = panel('takes');
    expect(dock.queryByLabelText('Render on')).toBeNull();
    fireEvent.click(dock.getByRole('button', { name: /Detail/ }));
    fireEvent.click(promptTools());
    await dock.findByRole('option', { name: 'fal.ai' });
    expect(dock.getByText('Advanced prompts and generators').closest('details').open).toBe(false);
    fireEvent.change(dock.getByLabelText('Render on'), { target: { value: 'fal' } });
    expect(dock.getByLabelText('Start frame')).toHaveValue('detail.png');
    const model = 'fal-ai/minimax/hailuo-02/standard/image-to-video';
    fireEvent.change(dock.getByLabelText('Model'), { target: { value: model } });
    expect(await dock.findByText('1920×1080')).toBeVisible();
    expect(dock.getByText('4:3 · 1.25 s')).toBeVisible();
    expect(dock.getByText(/Queue 6 s clip/)).toBeVisible();
    const input = { lane: 'fal', model, shotIds: ['pier'], startStill: 'detail.png', onlyApproved: false,
      draftVersionId: SAVED.id, expectedContentHash: SAVED.contentHash, expectedFinishingRevision: 'f1' };
    expect(previewFilmClips).toHaveBeenCalledWith('example', input, { silent: true });
    expect(queueFilmClips).not.toHaveBeenCalled();
    fireEvent.click(dock.getByRole('button', { name: 'Queue clip' }));
    await waitFor(() => expect(queueFilmClips).toHaveBeenCalledExactlyOnceWith('example', input, { silent: true }));
    expect(await dock.findByRole('button', { name: 'Clip rendering…' })).toBeDisabled();
    expect(screen.queryByRole('dialog', { name: 'Shot editor' })).toBeNull();
  });

  it('keeps the shot renderer and start frame through a rejection and save, then queues just the reviewed shot', async () => {
    const work = rendering();
    const next = { ...SAVED, contentHash: 'c'.repeat(64) };
    const changed = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion | rejected]]');
    saveWritersRoomDraft.mockResolvedValueOnce(savedWork(next, { activeDraftBody: changed }));
    previewFilmClips.mockResolvedValueOnce({ lane: 'grok', estimateUsd: null, shots: [
      { shotId: 'pier', still: 'pier.png', clipSec: 6, prompt: 'Light fades', sentPrompt: 'Light fades', promptAdditions: [] },
    ] });
    queueFilmClips.mockResolvedValueOnce({ jobs: [{ jobId: 'one-shot', shotId: 'pier' }] });
    open('/film/example/shot/pier', work);
    const editor = await waitFor(openShotEditor);
    fireEvent.click(motionTake(editor));
    fireEvent.click(editor.getByRole('button', { name: 'Reject' }));
    await editor.findByRole('option', { name: 'Grok' });
    fireEvent.change(editor.getByLabelText('Render on'), { target: { value: 'grok' } });
    expect(editor.getByLabelText('Start frame')).toHaveValue('pier.png');
    expect(editor.getByRole('button', { name: 'Queue clip' })).toBeDisabled();
    expect(saveWritersRoomDraft).toHaveBeenCalledWith('example', changed, expect.anything());
    expect(await editor.findByText(/Queueing accepts this render without a price estimate/)).toBeVisible();
    expect(editor.queryByRole('checkbox', { name: /without a price estimate/ })).toBeNull();
    expect(editor.getByLabelText('Render on')).toHaveValue('grok');
    const input = { lane: 'grok', shotIds: ['pier'], startStill: 'pier.png', onlyApproved: false, draftVersionId: next.id,
      expectedContentHash: next.contentHash, expectedFinishingRevision: null };
    expect(previewFilmClips).toHaveBeenCalledWith('example', input, { silent: true });
    expect(queueFilmClips).not.toHaveBeenCalled();
    fireEvent.click(editor.getByRole('button', { name: 'Queue clip' }));
    await waitFor(() => expect(queueFilmClips).toHaveBeenCalledExactlyOnceWith('example', { ...input, acceptUnpriced: true }, { silent: true }));
    expect(await editor.findByRole('button', { name: 'Clip rendering…' })).toBeDisabled();
    expect(motionTake(editor)).toHaveTextContent('Rejected');
  });

  it.each([false, true])('shows a single-clip queue receipt in the take bin, follows status, and settles it (custom: %s)', async (custom) => {
    const work = rendering();
    const job = { jobId: 'pending-clip', shotId: 'pier', draftId: SAVED.id, status: 'queued' };
    let queue = { jobs: [], failed: [] };
    const originalList = listFilmClips.getMockImplementation();
    const originalPreview = previewFilmClips.getMockImplementation();
    try {
      listFilmClips.mockImplementation(async () => queue);
      previewFilmClips.mockImplementation(async (_id, input) => ({ lane: 'grok', estimateUsd: null, shots: [
        { shotId: 'pier', still: 'pier.png', clipSec: 6, prompt: input.motionOverride ?? 'Light fades', sentPrompt: input.motionOverride ?? 'Light fades', promptAdditions: [] },
      ] }));
      queueFilmClips.mockImplementationOnce(async () => {
        queue = { jobs: [job], failed: [] };
        return { jobs: [{ jobId: job.jobId, shotId: job.shotId }] };
      });
      await openFilm(work, '/film/example/shot/pier');
      const dock = panel('takes');
      fireEvent.click(promptTools());
      await dock.findByRole('option', { name: 'Grok' });
      fireEvent.change(dock.getByLabelText('Render on'), { target: { value: 'grok' } });
      if (custom) {
        fireEvent.click(dock.getByRole('button', { name: 'Customize render prompt' }));
        fireEvent.change(dock.getByRole('textbox', { name: 'Motion for this render only' }), { target: { value: 'A lantern tilts.' } });
      }
      await dock.findByText(/Queueing accepts this render/);
      fireEvent.click(dock.getByRole('button', { name: 'Queue clip' }));
      const bin = within(dock.getByRole('region', { name: 'Shot takes' }));
      expect(await bin.findByText('Clip queued')).toBeVisible();
      expect(bin.getAllByText('Clip queued')).toHaveLength(1);
      expect(bin.queryByRole('button', { name: /Clip queued/ })).toBeNull();
      queue = { jobs: [{ ...job, status: 'running' }], failed: [] };
      await pushSocket('media-jobs:changed', {});
      expect(await bin.findByText('Clip rendering')).toBeVisible();
      // Open the full editor while the job is active; its bin sees the same job, not a second take.
      fireEvent.click(dock.getByRole('button', { name: 'Shot editor' }));
      const editor = within(await screen.findByRole('dialog', { name: 'Shot editor' }));
      const editorBin = within(editor.getByRole('region', { name: 'Shot takes' }));
      expect(await editorBin.findByText('Clip rendering')).toBeVisible();
      if (custom) {
        queue = { jobs: [], failed: [{ ...job, status: 'failed', error: 'Provider refused' }] };
        await pushSocket('video-gen:failed', { generationId: job.jobId, error: 'Provider refused' });
      } else {
        queue = { jobs: [], failed: [] };
        const filed = work.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE new.mp4 | New clip]]');
        getWritersRoomWork.mockResolvedValue({ ...work, activeDraftBody: filed, drafts: [{ ...work.drafts[0], contentHash: 'c'.repeat(64) }] });
        await pushSocket('video-gen:completed', { generationId: job.jobId, filename: 'new.mp4' });
        await pushWorkChanged({ draftId: SAVED.id, part: 'body' });
        expect(await editorBin.findByRole('button', { name: /New clip/ })).toBeVisible();
        expect(editorBin.getAllByRole('button', { name: /New clip/ })).toHaveLength(1);
        expect(editorBin.getByText('New clip ready: New clip')).toBeVisible();
        expect(editorBin.getByRole('button', { name: /New clip/ })).toHaveAttribute('aria-pressed', 'false');
      }
      await waitFor(() => expect(editorBin.queryByText('Clip rendering')).toBeNull());
      expect(editorBin.queryByText('Clip queued')).toBeNull();
    } finally {
      listFilmClips.mockImplementation(originalList);
      previewFilmClips.mockImplementation(originalPreview);
    }
  });

  it('restores the pending card from a fresh queue read without showing other shots or versions', async () => {
    listFilmClips.mockResolvedValueOnce({ jobs: [
      { jobId: 'one', shotId: 'pier', draftId: SAVED.id, status: 'running' },
      { jobId: 'other-shot', shotId: 'cabin', draftId: SAVED.id, status: 'queued' },
      { jobId: 'other-version', shotId: 'pier', draftId: 'unrelated', status: 'queued' },
    ], failed: [] });
    await openFilm(rendering(), '/film/example/shot/pier');
    const bin = within(panel('takes').getByRole('region', { name: 'Shot takes' }));
    expect(await bin.findByText('Clip rendering')).toBeVisible();
    expect(bin.getAllByText('Clip rendering')).toHaveLength(1);
    expect(bin.queryByText('Clip queued')).toBeNull();
  });

  it('tells the director why a Film Look edit was refused on a page with unsaved text and saves the next one against the refreshed revision', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    saveWritersRoomFinishing.mockRejectedValueOnce(Object.assign(new Error('This film finishing changed elsewhere. Reload the draft to get the latest look and effects.'), { status: 409 }));
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f3', filmLook, shots }));
    await openScript(base);
    typeInShot('A boat sinks.');
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    // The other writer also changed the frame, which shows when the refreshed slot has rendered.
    getWritersRoomWork.mockResolvedValue({ ...base, drafts: [{ ...base.drafts[0], finishing: { ...finishing('f2'), frame: { aspect: '16:9', height: 720 } } }] });

    openPanel('look');
    fireEvent.click(kodakTile());
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('This film finishing changed elsewhere'), expect.anything()));
    await waitFor(() => expect(panel('look').getByLabelText('Height')).toHaveValue('720'));

    fireEvent.click(panel('look').getByRole('button', { name: 'Kodak Vision3 250D' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2));
    expect(saveWritersRoomFinishing.mock.calls[1][2].baseRevision).toBe('f2');
    expect(shotText()).toHaveValue('A boat sinks.');
    toastError.mockRestore();
  });

  it('shows a draft saved elsewhere on an idle page without a reload', async () => {
    await openFilm(base);
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await findEditedLine()).toBeInTheDocument();
    expect(changedElsewhere()).not.toBeInTheDocument();
  });

  it('ignores another work\'s change', async () => {
    await openFilm(base);
    const reads = getWritersRoomWork.mock.calls.length;
    await pushWorkChanged({ workId: 'other', draftId: 'one', part: 'body' });
    await act(async () => {});
    expect(getWritersRoomWork).toHaveBeenCalledTimes(reads);
  });

  it('keeps unsaved text, offers a choice, and discards it only on request', async () => {
    await openScript(base);
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await findChangedElsewhere()).toBeInTheDocument();
    expect(shotText()).toHaveValue('A boat sails.');

    keepEditing();
    expect(changedElsewhere()).not.toBeInTheDocument();
    expect(shotText()).toHaveValue('A boat sails.');

    await pushWorkChanged({ draftId: 'one', part: 'body' });
    fireEvent.click(await screen.findByRole('button', { name: 'Reload (discard mine)' }));
    await waitFor(() => expect(changedElsewhere()).not.toBeInTheDocument());
    expect(savedStatus()).toBeInTheDocument();
    // The reload refetches asynchronously: open the editor only once the new text has rendered.
    await screen.findAllByText('A boat sinks.');
    await waitFor(editButton);
    editShot();
    await waitFor(() => expect(shotText().value).toContain('A boat sinks.'));
  });

  it('keeps unsaved text when shots are edited through the API, and takes the settings of that edit', async () => {
    await openScript(base);
    typeInShot('A boat sails.');
    const split = applyFilmShotEdits({ body: draft.activeDraftBody, shots: {}, tracks: [], previz: { cast: [], shots: {} } }, [{ op: 'split', shotId: 'pier', atSec: 1 }]).version;
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: split.body, drafts: [{ id: 'one', contentHash: 'b'.repeat(64), finishing: { ...finishing('f2'), shots: split.shots } }] });
    await pushWorkChanged({ draftId: 'one', part: 'all' });
    expect(await findChangedElsewhere()).toBeInTheDocument();
    expect(shotText()).toHaveValue('A boat sails.');
    expect(saveWritersRoomDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Reload (discard mine)' }));
    await waitFor(() => expect(changedElsewhere()).not.toBeInTheDocument());
    await waitFor(() => expect(shotList().getByText(/pier-2/)).toBeInTheDocument());
  });

  it('replays a render filed as a TAKE note onto unsaved text, so the next save carries the new baseline', async () => {
    await openScript(base);
    typeInShot('A boat sails.');
    const filed = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE pier-2.png | Render]]');
    const hash = 'c'.repeat(64);
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: filed, drafts: [{ ...base.drafts[0], contentHash: hash }] });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    // The pier shot shows the filed render once it has been replayed onto the unsaved text.
    await waitFor(() => expect(document.querySelector('img[src$="/pier-2.webp"]')).toBeInTheDocument());
    expect(shotText().value).toContain('A boat sails.');
    expect(changedElsewhere()).not.toBeInTheDocument();

    saveWritersRoomDraft.mockClear();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...base, activeDraftBody: filed.replace('A boat drifts.', 'A boat sails.') });
    saveScript();
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalled());
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('[[TAKE pier-2.png | Render]]');
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('A boat sails.');
    expect(saveWritersRoomDraft.mock.calls[0][2].baseDraft.contentHash).toBe(hash);
  });

  it('raises the banner again when a save is refused after Keep editing', async () => {
    await openScript(base);
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await findChangedElsewhere();
    keepEditing();
    expect(changedElsewhere()).not.toBeInTheDocument();
    saveWritersRoomDraft.mockRejectedValueOnce(Object.assign(new Error('This draft changed elsewhere'), { status: 409, code: 'DRAFT_CONFLICT' }));
    saveScript();
    expect(await findChangedElsewhere()).toBeInTheDocument();
  });

  it('says the latest script text is still on its way, and drops the notice when it arrives', async () => {
    open('/film/example', { ...base, activeDraftTextPending: true });
    expect(await screen.findByText(/not on this machine yet/)).toBeInTheDocument();
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await findEditedLine()).toBeInTheDocument();
    expect(screen.queryByText(/not on this machine yet/)).not.toBeInTheDocument();
  });

  it('merges a soundtrack saved elsewhere while the script has unsaved text', async () => {
    const track = (muted) => ({ role: 'score', filename: 'score.wav', label: 'score.wav', offsetSec: 0, gain: 1, muted });
    const withTrack = (revision, muted) => ({ ...base, drafts: [{ ...base.drafts[0], soundtrack: { revision, tracks: [track(muted)] } }] });
    await openScript(withTrack('r1', false));
    typeInShot('A boat sails.');
    openPanel('soundtrack');
    expect(muteScore()).not.toBeChecked();
    getWritersRoomWork.mockResolvedValue(withTrack('r2', true));
    await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
    await waitFor(() => expect(muteScore()).toBeChecked());
    expect(changedElsewhere()).not.toBeInTheDocument();
    openPanel('shots');
    expect(shotText()).toHaveValue('A boat sails.');
  });

  it('previews a stills batch without queueing, queues it on confirm and shows each shot rendering across a reload', async () => {
    // A reload: the queue still holds a still for pier.
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'old-job', shotId: 'pier', draftId: SAVED.id, status: 'running' }] });
    open('/film/example/shot/pier', rendering());
    await waitFor(shotList);
    await waitFor(() => expect(stillSpinner('pier')).toBeInTheDocument());
    expect(stillSpinner('cabin')).toBeNull();
    await pushSocket('image-gen:completed', { generationId: 'old-job' });
    expect(stillSpinner('pier')).toBeNull();

    const input = { draftVersionId: SAVED.id, expectedContentHash: SAVED.contentHash };
    previewFilmStills.mockResolvedValue({ draftId: SAVED.id, mode: 'codex', model: 'gpt-image-2', count: 1, perImageUsd: null, estimateUsd: null, shots: [{
      shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', hasTake: false, composed: true,
      prompt: 'A Journey. Close.\nA door opens.', promptAdditions: [{ id: 'scene-title', label: 'Work title', text: 'A Journey.' }],
      sentPrompt: 'A Journey. Close.\nA door opens.',
      skippedReferences: [{ name: 'Mara', filename: 'mara-sheet.png', reason: 'unsupported' }],
    }] });
    fireEvent.click(stillsButton(1));
    const batch = await waitFor(stillsBatch);
    expect(await batch.findByText('Render 1 still on Codex · gpt-image-2. No price estimate for this renderer.')).toBeInTheDocument();
    expect(previewFilmStills).toHaveBeenCalledWith('example', input, { silent: true });
    expect(batch.getByText('Composed from the script')).toBeInTheDocument();
    expect(batch.getByText("Mara's reference sheet is not sent: this renderer takes no more reference images.")).toBeInTheDocument();
    expect(queueFilmStills).not.toHaveBeenCalled();

    queueFilmStills.mockResolvedValueOnce({ draftId: SAVED.id, mode: 'codex', model: 'gpt-image-2', jobs: [{ jobId: 'new-job', shotId: 'cabin' }] });
    fireEvent.click(batch.getByRole('button', { name: 'Render 1 still' }));
    await waitFor(() => expect(queueFilmStills).toHaveBeenCalledWith('example', input, { silent: true }));
    await waitFor(() => expect(stillSpinner('cabin')).toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Render stills' })).toBeNull();
    await pushSocket('image-gen:failed', { generationId: 'new-job' });
    expect(stillSpinner('cabin')).toBeNull();
  });

  it.each(['empty', 'rejected-only'])('counts and retries a failed still for a %s shot', async (picture) => {
    const activeDraftBody = picture === 'rejected-only' ? draft.activeDraftBody.replace(
      '[[SHOT cabin 6s | Close.]]', '[[SHOT cabin 6s | Close.]]\n[[TAKE rejected.png | Old | rejected]]',
    ) : draft.activeDraftBody;
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: SAVED.id, status: 'queued' }], failed: [] });
    open('/film/example/shot/pier', rendering({ activeDraftBody }));
    await waitFor(shotList);
    await waitFor(() => expect(stillSpinner('cabin')).toBeInTheDocument());
    expect(stillsButton(0)).toBeDisabled();
    const strip = queueStrip('Stills');
    expect(strip.getByText('1 rendering')).toBeInTheDocument();

    await pushSocket('image-gen:failed', { generationId: 'cabin-job', error: 'Provider said no' });
    expect(stillSpinner('cabin')).toBeNull();
    expect(stillFailed('cabin')).toHaveAttribute('title', 'Provider said no');
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    expect(stillsButton(1)).toBeEnabled();

    retryFailedFilmStills.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-job', shotId: 'cabin', retriedFrom: 'cabin-job' }] });
    retryFailed(strip);
    await waitFor(() => expect(stillSpinner('cabin')).toBeInTheDocument());
    expect(retryFailedFilmStills).toHaveBeenCalledTimes(1);
    expect(retryFailedFilmStills).toHaveBeenCalledWith('example');
    expect(stillFailed('cabin')).toBeNull();

    cancelQueuedFilmStills.mockResolvedValueOnce({ canceled: 1 });
    cancelQueued(strip);
    await waitFor(() => expect(cancelQueuedFilmStills).toHaveBeenCalledWith('example'));
    await pushSocket('image-gen:canceled', { generationId: 'retry-job' });
    expect(stillSpinner('cabin')).toBeNull();
    expect(stillFailed('cabin')).toBeNull();
  });

  it.each([
    ['still', listFilmStills],
    ['clip', listFilmClips],
  ])('moves a waiting %s with Run next and follows the queue as it reorders and starts jobs', async (noun, listJobs) => {
    const job = (shotId, status) => ({ jobId: `${shotId}-job`, shotId, draftId: SAVED.id, status });
    const queueReads = (jobs) => listJobs.mockResolvedValueOnce({ jobs, failed: [] });
    queueReads([job('pier', 'queued'), job('cabin', 'queued')]);
    open('/film/example/shot/pier', rendering());
    const waitingShots = () => within(screen.getByRole('list', { name: `Waiting ${noun}s`, hidden: true })).getAllByRole('listitem', { hidden: true }).map((row) => row.querySelector('strong').textContent);
    await waitFor(() => expect(waitingShots()).toEqual(['pier', 'cabin']));

    let settle;
    runMediaJobNext.mockReturnValueOnce(new Promise((resolve) => { settle = resolve; }));
    const button = screen.getByRole('button', { name: `Run next: ${noun} for shot cabin`, hidden: true });
    fireEvent.click(button);
    expect(runMediaJobNext).toHaveBeenCalledWith('cabin-job', { silent: true });
    expect(button).toBeDisabled();
    queueReads([job('cabin', 'queued'), job('pier', 'queued')]);
    await pushSocket('media-jobs:changed', {});
    await waitFor(() => expect(waitingShots()).toEqual(['cabin', 'pier']));
    await act(async () => settle({ moved: true, position: 1 }));
    expect(screen.getByRole('button', { name: `Run next: ${noun} for shot cabin`, hidden: true })).toBeEnabled();

    // A started job can no longer be moved, but its shot is still rendering.
    queueReads([job('cabin', 'running'), job('pier', 'queued')]);
    await pushSocket('media-jobs:changed', {});
    await waitFor(() => expect(waitingShots()).toEqual(['pier']));
    expect(queueStrip(noun === 'still' ? 'Stills' : 'Clips').getByText('2 rendering')).toBeInTheDocument();
  });

  it('names how many failed stills changed since they failed, so the director queues them again from the batch', async () => {
    listFilmStills.mockResolvedValueOnce({ jobs: [], failed: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: SAVED.id, status: 'failed', error: 'Refused' }] });
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => 'toast');
    open('/film/example/shot/pier', rendering());
    const strip = await waitFor(() => queueStrip('Stills'));
    retryFailedFilmStills.mockResolvedValueOnce({ retried: 0, skipped: 1, failed: 0, jobs: [], changed: ['cabin'] });
    retryFailed(strip);
    await waitFor(() => expect(retryFailedFilmStills).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('1 shot changed since they failed. Queue them again from the batch.'));
    toastInfo.mockRestore();
  });

  it('shows a spinner for every still a partly admitted batch queued, with the queue refusal', async () => {
    open('/film/example/shot/pier', rendering());
    await waitFor(shotList);
    previewFilmStills.mockResolvedValue({ draftId: SAVED.id, mode: 'codex', model: 'gpt-image-2', count: 2, perImageUsd: null, estimateUsd: null, skipped: [], shots: ['pier', 'cabin'].map((shotId) => ({
      shotId, number: 1, heading: 'INT.', direction: '', hasTake: false, composed: true, prompt: 'A Journey.', promptAdditions: [], sentPrompt: 'A Journey.',
    })) });
    fireEvent.click(screen.getByRole('button', { name: 'Selected shots…' }));
    const batch = await waitFor(stillsBatch);
    fireEvent.click(batch.getByRole('checkbox', { name: /pier/ }));
    fireEvent.click(batch.getByRole('checkbox', { name: /cabin/ }));
    await batch.findByRole('button', { name: 'Render 2 stills' });
    queueFilmStills.mockRejectedValueOnce(Object.assign(new Error('Queued 2 of 3 stills: the media queue is full'), {
      context: { jobs: [{ jobId: 'j1', shotId: 'pier' }, { jobId: 'j2', shotId: 'cabin' }] },
    }));
    fireEvent.click(batch.getByRole('button', { name: 'Render 2 stills' }));
    expect(await batch.findByRole('alert')).toHaveTextContent('Queued 2 of 3 stills: the media queue is full');
    expect(stillSpinner('pier')).toBeInTheDocument();
    expect(stillSpinner('cabin')).toBeInTheDocument();
  });

  it('shows a failed read of the stills list as an error instead of nothing rendering', async () => {
    listFilmStills.mockRejectedValueOnce(new Error('Queue unavailable'));
    open('/film/example/shot/pier', rendering());
    expect(await screen.findByText(/Could not read the stills in the render queue: Queue unavailable/)).toBeInTheDocument();
  });

  it('previews a clips batch with its price, needs a tick when the renderer has no price, and shows each clip rendering once queued', async () => {
    open('/film/example/shot/pier', rendering());
    await waitFor(shotList);
    const clip = { shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', seconds: 6, clipSec: 6, prompt: 'A door opens.', promptAdditions: [], sentPrompt: 'A door opens.' };
    const priced = { draftId: SAVED.id, lane: 'fal', model: 'fal-ai/example', count: 1, skipped: [{ shotId: 'pier', reason: 'already has a clip' }], collect: [], unpriced: 0, estimateUsd: 0.6, shots: [{ ...clip, costUsd: 0.6 }] };
    const unpriced = { ...priced, lane: 'grok', model: null, unpriced: 1, estimateUsd: null, shots: [{ ...clip, costUsd: null }] };
    previewFilmClips.mockImplementation(async (_id, input) => (input.lane === 'grok' ? unpriced : priced));

    fireEvent.click(screen.getByRole('button', { name: /^Clips for shots with a still/ }));
    const batch = within(await screen.findByRole('region', { name: 'Queue clips' }));
    const renderer = () => batch.getByLabelText('Renderer');
    // Nothing is previewed (or preselected) until the director chooses a renderer.
    expect(renderer()).toHaveValue('');
    expect(previewFilmClips).not.toHaveBeenCalled();
    fireEvent.change(renderer(), { target: { value: 'fal' } });
    fireEvent.change(batch.getByLabelText('Model'), { target: { value: batch.getByLabelText('Model').querySelectorAll('option')[1].value } });
    expect(await batch.findByText(/Queue 1 clip on .*About \$0\.60\./)).toBeInTheDocument();
    expect(batch.getByText('1 shot skipped')).toBeInTheDocument();
    expect(previewFilmClips).toHaveBeenLastCalledWith('example', expect.objectContaining({ draftVersionId: SAVED.id, lane: 'fal', onlyApproved: true }), { silent: true });
    expect(queueFilmClips).not.toHaveBeenCalled();

    fireEvent.change(renderer(), { target: { value: 'grok' } });
    expect(await batch.findByText(/Price unknown for this renderer\./)).toBeInTheDocument();
    const queueButton = batch.getByRole('button', { name: 'Queue 1 clip' });
    expect(queueButton).toBeDisabled();
    fireEvent.click(batch.getByRole('checkbox', { name: /without a price estimate/ }));
    expect(queueButton).toBeEnabled();

    queueFilmClips.mockResolvedValueOnce({ draftId: SAVED.id, lane: 'grok', model: null, collected: 0, jobs: [{ jobId: 'clip-job', shotId: 'cabin' }] });
    fireEvent.click(queueButton);
    await waitFor(() => expect(queueFilmClips).toHaveBeenCalledWith('example', expect.objectContaining({ lane: 'grok', acceptUnpriced: true }), { silent: true }));
    await waitFor(() => expect(clipSpinner('cabin')).toBeInTheDocument());
    const strip = queueStrip('Clips');
    expect(strip.getByText('1 rendering')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Queue clips' })).toBeNull();
    await pushSocket('video-gen:completed', { generationId: 'clip-job' });
    expect(clipSpinner('cabin')).toBeNull();
  });

  it('shows a failed clip with Retry failed and queues it again', async () => {
    listFilmClips.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-clip', shotId: 'cabin', draftId: SAVED.id, status: 'running' }], failed: [] });
    open('/film/example/shot/pier', rendering());
    await waitFor(shotList);
    await waitFor(() => expect(clipSpinner('cabin')).toBeInTheDocument());
    await pushSocket('video-gen:failed', { generationId: 'cabin-clip', error: 'Provider said no' });
    const strip = queueStrip('Clips');
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    retryFailedFilmClips.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-clip', shotId: 'cabin', retriedFrom: 'cabin-clip' }] });
    retryFailed(strip);
    await waitFor(() => expect(clipSpinner('cabin')).toBeInTheDocument());
    expect(retryFailedFilmClips).toHaveBeenCalledWith('example');
    expect(retryFailedFilmStills).not.toHaveBeenCalled();

    cancelQueuedFilmClips.mockResolvedValueOnce({ canceled: 1 });
    cancelQueued(strip);
    await waitFor(() => expect(cancelQueuedFilmClips).toHaveBeenCalledWith('example'));
    expect(cancelQueuedFilmStills).not.toHaveBeenCalled();
  });

  it('files a storyboard picture the director picks as a "Storyboard" take of the open shot', async () => {
    listWritersRoomAnalyses.mockResolvedValue([
      { id: 'newer-failed', kind: 'script', status: 'failed' },
      { id: 'latest', kind: 'script', status: 'succeeded' },
    ]);
    getWritersRoomAnalysis.mockResolvedValue({
      id: 'latest', kind: 'script', status: 'succeeded',
      result: { scenes: [{ id: 'sc-1', heading: 'EXT. HARBOUR - DAY' }, { id: 'sc-2', heading: 'INT. CABIN - DAY' }, { id: 'sc-3', heading: 'No picture yet' }] },
      sceneImages: { 'sc-1': { filename: 'harbour.png' }, 'sc-2': { filename: 'cabin-board.png' } },
    });
    const onSave = saveWritersRoomDraft.mockResolvedValue({ ...draft, activeDraftVersionId: SAVED.id, drafts: [SAVED] });
    open('/film/example/shot/cabin', rendering());
    await waitFor(() => openPanel('takes'));
    fireEvent.click(await screen.findByRole('button', { name: 'From storyboard' }));
    const pictures = within(await screen.findByRole('region', { name: 'Storyboard pictures' }));
    expect(await pictures.findByText('EXT. HARBOUR - DAY')).toBeInTheDocument();
    expect(listWritersRoomAnalyses).toHaveBeenCalledWith('example', { silent: true });
    expect(getWritersRoomAnalysis).toHaveBeenCalledWith('example', 'latest', { silent: true });
    expect(pictures.queryByText('No picture yet')).toBeNull();
    fireEvent.click(pictures.getByRole('button', { name: 'Use INT. CABIN - DAY as a take' }));
    // The pick saves itself: the shot's TAKE notes now list it under the label "Storyboard".
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const savedBody = onSave.mock.calls.at(-1)[1];
    expect(savedBody).toMatch(/\[\[SHOT cabin 6s \| Close\.\]\]\s*\n\s*\[\[TAKE cabin-board\.png \| Storyboard\]\]/);
    expect(savedBody).not.toContain('harbour.png');
  });

  it('offers storyboard setup and refresh instead of an unavailable import when the film has no adapted scenes', async () => {
    listWritersRoomAnalyses.mockResolvedValue([]);
    open('/film/example/shot/cabin', rendering());
    await waitFor(() => openPanel('takes'));
    fireEvent.click(await screen.findByRole('button', { name: 'From storyboard' }));
    const pictures = within(await screen.findByRole('region', { name: 'Storyboard pictures' }));
    expect(await pictures.findByText(/No storyboard scenes are available yet. Run Adapt/)).toBeInTheDocument();
    expect(pictures.getByRole('link', { name: 'Open Writers Room Storyboard' })).toHaveAttribute('href', '/writers-room/works/example?storyboard=boards');
    expect(pictures.queryByRole('alert')).toBeNull();
    expect(pictures.queryByRole('button', { name: /Use.*as a take/ })).toBeNull();

    listWritersRoomAnalyses.mockResolvedValue([{ id: 'ready', kind: 'script', status: 'succeeded' }]);
    getWritersRoomAnalysis.mockResolvedValue({ result: { scenes: [{ id: 'sc-1', heading: 'INT. CABIN' }] }, sceneImages: {} });
    fireEvent.click(pictures.getByRole('button', { name: 'Refresh pictures' }));
    expect(await pictures.findByText(/No storyboard pictures have been rendered yet/)).toBeInTheDocument();

    getWritersRoomAnalysis.mockResolvedValue({ result: { scenes: [{ id: 'sc-1', heading: 'INT. CABIN' }] }, sceneImages: { 'sc-1': { filename: 'new-board.png' } } });
    fireEvent.click(pictures.getByRole('button', { name: 'Refresh pictures' }));
    expect(await pictures.findByRole('button', { name: 'Use INT. CABIN as a take' })).toBeInTheDocument();
  });

  it('keeps a failed storyboard request distinct from an empty storyboard', async () => {
    listWritersRoomAnalyses.mockRejectedValueOnce(new Error('Storyboard could not be loaded'));
    open('/film/example/shot/cabin', rendering());
    await waitFor(() => openPanel('takes'));
    fireEvent.click(await screen.findByRole('button', { name: 'From storyboard' }));
    const pictures = within(await screen.findByRole('region', { name: 'Storyboard pictures' }));
    expect(await pictures.findByRole('alert')).toHaveTextContent('Storyboard could not be loaded');
    expect(pictures.queryByText(/No storyboard/)).toBeNull();
    listWritersRoomAnalyses.mockResolvedValueOnce([]);
    fireEvent.click(pictures.getByRole('button', { name: 'Retry' }));
    expect(await pictures.findByText(/No storyboard scenes are available yet/)).toBeInTheDocument();
    expect(pictures.getByRole('link', { name: 'Open Writers Room Storyboard' })).toBeInTheDocument();
  });

  it('asks for a saved script before rendering stills', async () => {
    open('/film/example/script/pier', { ...draft, activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }] });
    await waitFor(editButton);
    const text = editShot();
    fireEvent.change(text, { target: { value: text.value.replace('drifts', 'docks') } });
    openPanel('shots');
    expect(stillsButton(1)).toBeDisabled();
    expect(screen.getByText('Save the script before rendering stills.')).toBeInTheDocument();
    expect(previewFilmStills).not.toHaveBeenCalled();
  });
});


import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { pushWorkChanged, pushSocket, draft, open } from '../test/filmPageMocks.jsx';
import { getWritersRoomWork, saveWritersRoomDraft, listWritersRoomAnalyses, getWritersRoomAnalysis } from '../services/apiWritersRoom.js';
import { saveWritersRoomFinishing, listFilmStills, previewFilmStills, queueFilmStills, cancelQueuedFilmStills, retryFailedFilmStills, listFilmClips, previewFilmClips, queueFilmClips, cancelQueuedFilmClips, retryFailedFilmClips } from '../services/apiFilm.js';
import { runMediaJobNext } from '../services/apiMediaJobs.js';
import toast from '../components/ui/Toast';

describe('Film changes made elsewhere', () => {
  const finishing = (revision) => ({ revision, filmLook: null, shots: {} });
  const base = { ...draft, activeDraftVersionId: 'one', drafts: [{ id: 'one', contentHash: 'a'.repeat(64), finishing: finishing('f1') }] };
  const edited = draft.activeDraftBody.replace('A boat drifts.', 'A boat sinks.');
  const typeInShot = (text) => {
    fireEvent.click(screen.getByRole('button', { name: 'Edit shot pier' }));
    fireEvent.change(screen.getByLabelText('Shot pier text'), { target: { value: text } });
  };

  it('tells the director why a Film Look edit was refused on a page with unsaved text and saves the next one against the refreshed revision', async () => {
    const toastError = vi.spyOn(toast, 'error').mockImplementation(() => 'toast');
    getWritersRoomWork.mockResolvedValue(base);
    saveWritersRoomFinishing.mockRejectedValueOnce(Object.assign(new Error('This film finishing changed elsewhere. Reload the draft to get the latest look and effects.'), { status: 409 }));
    saveWritersRoomFinishing.mockImplementation(async (_id, _draftId, { filmLook, shots }) => ({ revision: 'f3', filmLook, shots }));
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sinks.');
    expect(screen.getByText(/Unsaved changes/)).toBeInTheDocument();
    getWritersRoomWork.mockResolvedValue({ ...base, drafts: [{ ...base.drafts[0], finishing: finishing('f2') }] });

    fireEvent.click(screen.getByRole('tab', { name: /Film Look/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 500T' }));
    await waitFor(() => expect(toastError).toHaveBeenCalledWith(expect.stringContaining('This film finishing changed elsewhere'), expect.anything()));
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(1));

    fireEvent.click(screen.getByRole('button', { name: 'Kodak Vision3 250D' }));
    await waitFor(() => expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(2));
    expect(saveWritersRoomFinishing.mock.calls[1][2].baseRevision).toBe('f2');
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sinks.');
    toastError.mockRestore();
  });

  it('shows a draft saved elsewhere on an idle page without a reload', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example');
    await screen.findByText('A boat drifts.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await screen.findByText('A boat sinks.')).toBeInTheDocument();
    expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument();
  });

  it('ignores another work\'s change', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example');
    await screen.findByText('A boat drifts.');
    const reads = getWritersRoomWork.mock.calls.length;
    await pushWorkChanged({ workId: 'other', draftId: 'one', part: 'body' });
    await act(async () => {});
    expect(getWritersRoomWork).toHaveBeenCalledTimes(reads);
  });

  it('keeps unsaved text, offers a choice, and discards it only on request', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await screen.findByText(/saved text changed elsewhere/)).toBeInTheDocument();
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');

    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');

    await pushWorkChanged({ draftId: 'one', part: 'body' });
    fireEvent.click(await screen.findByRole('button', { name: 'Reload (discard mine)' }));
    await waitFor(() => expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument());
    expect(screen.getByText(/Saved in Writers Room/)).toBeInTheDocument();
    // The reload refetches asynchronously: open the editor only once the new text has rendered.
    await screen.findAllByText('A boat sinks.');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
    await waitFor(() => expect(screen.getByLabelText('Shot pier text').value).toContain('A boat sinks.'));
  });

  it('replays a render filed as a TAKE note onto unsaved text, so the next save carries the new baseline', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    const filed = draft.activeDraftBody.replace('[[TAKE test.mp4 | Motion]]', '[[TAKE test.mp4 | Motion]]\n[[TAKE pier-2.png | Render]]');
    const hash = 'c'.repeat(64);
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: filed, drafts: [{ ...base.drafts[0], contentHash: hash }] });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await waitFor(() => expect(getWritersRoomWork.mock.calls.length).toBeGreaterThan(1));
    await act(async () => {});
    expect(screen.getByLabelText('Shot pier text').value).toContain('A boat sails.');
    expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument();

    saveWritersRoomDraft.mockClear();
    saveWritersRoomDraft.mockResolvedValueOnce({ ...base, activeDraftBody: filed.replace('A boat drifts.', 'A boat sails.') });
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(saveWritersRoomDraft).toHaveBeenCalled());
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('[[TAKE pier-2.png | Render]]');
    expect(saveWritersRoomDraft.mock.calls[0][1]).toContain('A boat sails.');
    expect(saveWritersRoomDraft.mock.calls[0][2].baseDraft.contentHash).toBe(hash);
  });

  it('raises the banner again when a save is refused after Keep editing', async () => {
    getWritersRoomWork.mockResolvedValue(base);
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    await screen.findByText(/saved text changed elsewhere/);
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument();
    saveWritersRoomDraft.mockRejectedValueOnce(Object.assign(new Error('This draft changed elsewhere'), { status: 409, code: 'DRAFT_CONFLICT' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save script' }));
    expect(await screen.findByText(/saved text changed elsewhere/)).toBeInTheDocument();
  });

  it('says the latest script text is still on its way, and drops the notice when it arrives', async () => {
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftTextPending: true });
    open('/film/example');
    expect(await screen.findByText(/not on this machine yet/)).toBeInTheDocument();
    getWritersRoomWork.mockResolvedValue({ ...base, activeDraftBody: edited });
    await pushWorkChanged({ draftId: 'one', part: 'body' });
    expect(await screen.findByText('A boat sinks.')).toBeInTheDocument();
    expect(screen.queryByText(/not on this machine yet/)).not.toBeInTheDocument();
  });

  it('merges a soundtrack saved elsewhere while the script has unsaved text', async () => {
    const track = (muted) => ({ role: 'score', filename: 'score.wav', label: 'score.wav', offsetSec: 0, gain: 1, muted });
    const withTrack = (revision, muted) => ({ ...base, drafts: [{ ...base.drafts[0], soundtrack: { revision, tracks: [track(muted)] } }] });
    getWritersRoomWork.mockResolvedValue(withTrack('r1', false));
    open('/film/example/script/pier');
    await screen.findByRole('button', { name: 'Edit shot pier' });
    typeInShot('A boat sails.');
    fireEvent.click(screen.getByRole('tab', { name: /Soundtrack/ }));
    expect(screen.getByLabelText('Mute Score')).not.toBeChecked();
    getWritersRoomWork.mockResolvedValue(withTrack('r2', true));
    await pushWorkChanged({ draftId: 'one', part: 'soundtrack' });
    await waitFor(() => expect(screen.getByLabelText('Mute Score')).toBeChecked());
    expect(screen.queryByText(/saved text changed elsewhere/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: /Shots/ }));
    expect(screen.getByLabelText('Shot pier text')).toHaveValue('A boat sails.');
  });

  it('previews a stills batch without queueing, queues it on confirm and shows each shot rendering across a reload', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    const work = { ...draft, activeDraftVersionId: saved.id, drafts: [saved] };
    getWritersRoomWork.mockResolvedValue(work);
    // A reload: the queue still holds a still for pier.
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'old-job', shotId: 'pier', draftId: saved.id, status: 'running' }] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('pier')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    await pushSocket('image-gen:completed', { generationId: 'old-job' });
    expect(within(row('pier')).queryByLabelText('Rendering a still')).toBeNull();

    const input = { draftVersionId: saved.id, expectedContentHash: saved.contentHash };
    previewFilmStills.mockResolvedValue({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', count: 1, perImageUsd: null, estimateUsd: null, shots: [{
      shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', hasTake: false, composed: true,
      prompt: 'A Journey. Close.\nA door opens.', promptAdditions: [{ id: 'scene-title', label: 'Work title', text: 'A Journey.' }],
      sentPrompt: 'A Journey. Close.\nA door opens.',
      skippedReferences: [{ name: 'Mara', filename: 'mara-sheet.png', reason: 'unsupported' }],
    }] });
    fireEvent.click(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' }));
    const panel = within(await screen.findByRole('region', { name: 'Render stills' }));
    expect(await panel.findByText('Render 1 still on Codex · gpt-image-2. No price estimate for this renderer.')).toBeInTheDocument();
    expect(previewFilmStills).toHaveBeenCalledWith('example', input, { silent: true });
    expect(panel.getByText('Composed from the script')).toBeInTheDocument();
    expect(panel.getByText("Mara's reference sheet is not sent: this renderer takes no more reference images.")).toBeInTheDocument();
    expect(queueFilmStills).not.toHaveBeenCalled();

    queueFilmStills.mockResolvedValueOnce({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', jobs: [{ jobId: 'new-job', shotId: 'cabin' }] });
    fireEvent.click(panel.getByRole('button', { name: 'Render 1 still' }));
    await waitFor(() => expect(queueFilmStills).toHaveBeenCalledWith('example', input, { silent: true }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(screen.queryByRole('region', { name: 'Render stills' })).toBeNull();
    await pushSocket('image-gen:failed', { generationId: 'new-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
  });

  it.each(['empty', 'rejected-only'])('counts and retries a failed still for a %s shot', async (picture) => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    const activeDraftBody = picture === 'rejected-only' ? draft.activeDraftBody.replace(
      '[[SHOT cabin 6s | Close.]]', '[[SHOT cabin 6s | Close.]]\n[[TAKE rejected.png | Old | rejected]]',
    ) : draft.activeDraftBody;
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftBody, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: saved.id, status: 'queued' }], failed: [] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (0)' })).toBeDisabled();
    const strip = within(screen.getByRole('status', { name: 'Stills in the queue' }));
    expect(strip.getByText('1 rendering')).toBeInTheDocument();

    await pushSocket('image-gen:failed', { generationId: 'cabin-job', error: 'Provider said no' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    expect(within(row('cabin')).getByText('Still failed')).toHaveAttribute('title', 'Provider said no');
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' })).toBeEnabled();

    retryFailedFilmStills.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-job', shotId: 'cabin', retriedFrom: 'cabin-job' }] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument());
    expect(retryFailedFilmStills).toHaveBeenCalledTimes(1);
    expect(retryFailedFilmStills).toHaveBeenCalledWith('example');
    expect(within(row('cabin')).queryByText('Still failed')).toBeNull();

    cancelQueuedFilmStills.mockResolvedValueOnce({ canceled: 1 });
    fireEvent.click(strip.getByRole('button', { name: 'Cancel queued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    await waitFor(() => expect(cancelQueuedFilmStills).toHaveBeenCalledWith('example'));
    await pushSocket('image-gen:canceled', { generationId: 'retry-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a still')).toBeNull();
    expect(within(row('cabin')).queryByText('Still failed')).toBeNull();
  });

  it.each([
    ['still', listFilmStills],
    ['clip', listFilmClips],
  ])('moves a waiting %s with Run next and follows the queue as it reorders and starts jobs', async (noun, listJobs) => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    const job = (shotId, status) => ({ jobId: `${shotId}-job`, shotId, draftId: saved.id, status });
    const queueReads = (jobs) => listJobs.mockResolvedValueOnce({ jobs, failed: [] });
    queueReads([job('pier', 'queued'), job('cabin', 'queued')]);
    open('/film/example/shot/pier');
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
    expect(within(screen.getByRole('status', { name: `${noun === 'still' ? 'Stills' : 'Clips'} in the queue` })).getByText('2 rendering')).toBeInTheDocument();
  });

  it('names how many failed stills changed since they failed, so the director queues them again from the batch', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockResolvedValueOnce({ jobs: [], failed: [{ jobId: 'cabin-job', shotId: 'cabin', draftId: saved.id, status: 'failed', error: 'Refused' }] });
    const toastInfo = vi.spyOn(toast, 'info').mockImplementation(() => 'toast');
    open('/film/example/shot/pier');
    const strip = within(await screen.findByRole('status', { name: 'Stills in the queue' }));
    retryFailedFilmStills.mockResolvedValueOnce({ retried: 0, skipped: 1, failed: 0, jobs: [], changed: ['cabin'] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(retryFailedFilmStills).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastInfo).toHaveBeenCalledWith('1 shot changed since they failed. Queue them again from the batch.'));
    toastInfo.mockRestore();
  });

  it('shows a spinner for every still a partly admitted batch queued, with the queue refusal', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    previewFilmStills.mockResolvedValue({ draftId: saved.id, mode: 'codex', model: 'gpt-image-2', count: 2, perImageUsd: null, estimateUsd: null, skipped: [], shots: ['pier', 'cabin'].map((shotId) => ({
      shotId, number: 1, heading: 'INT.', direction: '', hasTake: false, composed: true, prompt: 'A Journey.', promptAdditions: [], sentPrompt: 'A Journey.',
    })) });
    fireEvent.click(screen.getByRole('button', { name: 'Selected shots…' }));
    const panel = within(await screen.findByRole('region', { name: 'Render stills' }));
    fireEvent.click(panel.getByRole('checkbox', { name: /pier/ }));
    fireEvent.click(panel.getByRole('checkbox', { name: /cabin/ }));
    await panel.findByRole('button', { name: 'Render 2 stills' });
    queueFilmStills.mockRejectedValueOnce(Object.assign(new Error('Queued 2 of 3 stills: the media queue is full'), {
      context: { jobs: [{ jobId: 'j1', shotId: 'pier' }, { jobId: 'j2', shotId: 'cabin' }] },
    }));
    fireEvent.click(panel.getByRole('button', { name: 'Render 2 stills' }));
    expect(await panel.findByRole('alert')).toHaveTextContent('Queued 2 of 3 stills: the media queue is full');
    expect(within(row('pier')).getByLabelText('Rendering a still')).toBeInTheDocument();
    expect(within(row('cabin')).getByLabelText('Rendering a still')).toBeInTheDocument();
  });

  it('shows a failed read of the stills list as an error instead of nothing rendering', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmStills.mockRejectedValueOnce(new Error('Queue unavailable'));
    open('/film/example/shot/pier');
    expect(await screen.findByText(/Could not read the stills in the render queue: Queue unavailable/)).toBeInTheDocument();
  });

  it('previews a clips batch with its price, needs a tick when the renderer has no price, and shows each clip rendering once queued', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    const clip = { shotId: 'cabin', number: 2, heading: 'INT. CABIN - DAY', direction: 'Close.', seconds: 6, clipSec: 6, prompt: 'A door opens.', promptAdditions: [], sentPrompt: 'A door opens.' };
    const priced = { draftId: saved.id, lane: 'fal', model: 'fal-ai/example', count: 1, skipped: [{ shotId: 'pier', reason: 'already has a clip' }], unpriced: 0, estimateUsd: 0.6, shots: [{ ...clip, costUsd: 0.6 }] };
    const unpriced = { ...priced, lane: 'grok', model: null, unpriced: 1, estimateUsd: null, shots: [{ ...clip, costUsd: null }] };
    previewFilmClips.mockImplementation(async (_id, input) => (input.lane === 'grok' ? unpriced : priced));

    fireEvent.click(screen.getByRole('button', { name: /^Clips for shots with a still/ }));
    const panel = within(await screen.findByRole('region', { name: 'Queue clips' }));
    // Nothing is previewed (or preselected) until the director chooses a renderer.
    expect(panel.getByLabelText('Renderer')).toHaveValue('');
    expect(previewFilmClips).not.toHaveBeenCalled();
    fireEvent.change(panel.getByLabelText('Renderer'), { target: { value: 'fal' } });
    fireEvent.change(panel.getByLabelText('Model'), { target: { value: panel.getByLabelText('Model').querySelectorAll('option')[1].value } });
    expect(await panel.findByText(/Queue 1 clip on .*About \$0\.60\./)).toBeInTheDocument();
    expect(panel.getByText('1 shot skipped')).toBeInTheDocument();
    expect(previewFilmClips).toHaveBeenLastCalledWith('example', expect.objectContaining({ draftVersionId: saved.id, lane: 'fal', onlyApproved: true }), { silent: true });
    expect(queueFilmClips).not.toHaveBeenCalled();

    fireEvent.change(panel.getByLabelText('Renderer'), { target: { value: 'grok' } });
    expect(await panel.findByText(/Price unknown for this renderer\./)).toBeInTheDocument();
    const queueButton = panel.getByRole('button', { name: 'Queue 1 clip' });
    expect(queueButton).toBeDisabled();
    fireEvent.click(panel.getByRole('checkbox', { name: /without a price estimate/ }));
    expect(queueButton).toBeEnabled();

    queueFilmClips.mockResolvedValueOnce({ draftId: saved.id, lane: 'grok', model: null, jobs: [{ jobId: 'clip-job', shotId: 'cabin' }] });
    fireEvent.click(queueButton);
    await waitFor(() => expect(queueFilmClips).toHaveBeenCalledWith('example', expect.objectContaining({ lane: 'grok', acceptUnpriced: true }), { silent: true }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    const strip = within(screen.getByRole('status', { name: 'Clips in the queue' }));
    expect(strip.getByText('1 rendering')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Queue clips' })).toBeNull();
    await pushSocket('video-gen:completed', { generationId: 'clip-job' });
    expect(within(row('cabin')).queryByLabelText('Rendering a clip')).toBeNull();
  });

  it('shows a failed clip with Retry failed and queues it again', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listFilmClips.mockResolvedValueOnce({ jobs: [{ jobId: 'cabin-clip', shotId: 'cabin', draftId: saved.id, status: 'running' }], failed: [] });
    open('/film/example/shot/pier');
    const list = await screen.findByRole('list', { name: 'Shot list' });
    const row = (id) => within(list).getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    await pushSocket('video-gen:failed', { generationId: 'cabin-clip', error: 'Provider said no' });
    const strip = within(screen.getByRole('status', { name: 'Clips in the queue' }));
    expect(strip.getByText('1 failed')).toBeInTheDocument();
    retryFailedFilmClips.mockResolvedValueOnce({ retried: 1, skipped: 0, failed: 0, jobs: [{ jobId: 'retry-clip', shotId: 'cabin', retriedFrom: 'cabin-clip' }] });
    fireEvent.click(strip.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(within(row('cabin')).getByLabelText('Rendering a clip')).toBeInTheDocument());
    expect(retryFailedFilmClips).toHaveBeenCalledWith('example');
    expect(retryFailedFilmStills).not.toHaveBeenCalled();

    cancelQueuedFilmClips.mockResolvedValueOnce({ canceled: 1 });
    fireEvent.click(strip.getByRole('button', { name: 'Cancel queued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    await waitFor(() => expect(cancelQueuedFilmClips).toHaveBeenCalledWith('example'));
    expect(cancelQueuedFilmStills).not.toHaveBeenCalled();
  });

  it('files a storyboard picture the director picks as a "Storyboard" take of the open shot', async () => {
    const saved = { id: 'wr-draft-1', label: 'First', contentHash: 'a'.repeat(64) };
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    listWritersRoomAnalyses.mockResolvedValue([
      { id: 'newer-failed', kind: 'script', status: 'failed' },
      { id: 'latest', kind: 'script', status: 'succeeded' },
    ]);
    getWritersRoomAnalysis.mockResolvedValue({
      id: 'latest', kind: 'script', status: 'succeeded',
      result: { scenes: [{ id: 'sc-1', heading: 'EXT. HARBOUR - DAY' }, { id: 'sc-2', heading: 'INT. CABIN - DAY' }, { id: 'sc-3', heading: 'No picture yet' }] },
      sceneImages: { 'sc-1': { filename: 'harbour.png' }, 'sc-2': { filename: 'cabin-board.png' } },
    });
    const onSave = saveWritersRoomDraft.mockResolvedValue({ ...draft, activeDraftVersionId: saved.id, drafts: [saved] });
    open('/film/example/shot/cabin');
    fireEvent.click(await screen.findByRole('tab', { name: /Takes & Prompt/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'From storyboard' }));
    const pictures = within(await screen.findByRole('region', { name: 'Storyboard pictures' }));
    expect(await pictures.findByText('EXT. HARBOUR - DAY')).toBeInTheDocument();
    expect(listWritersRoomAnalyses).toHaveBeenCalledWith('example', { silent: true });
    expect(getWritersRoomAnalysis).toHaveBeenCalledWith('example', 'latest', { silent: true });
    expect(pictures.queryByText('No picture yet')).toBeNull();
    fireEvent.click(pictures.getByRole('button', { name: 'Use INT. CABIN - DAY as a take' }));
    // The pick is an unsaved script edit: the shot's TAKE notes now list it under the label "Storyboard".
    fireEvent.click(await screen.findByRole('button', { name: 'Save script' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const savedBody = onSave.mock.calls.at(-1)[1];
    expect(savedBody).toMatch(/\[\[SHOT cabin 6s \| Close\.\]\]\s*\n\s*\[\[TAKE cabin-board\.png \| Storyboard\]\]/);
    expect(savedBody).not.toContain('harbour.png');
  });

  it('asks for a saved script before rendering stills', async () => {
    getWritersRoomWork.mockResolvedValue({ ...draft, activeDraftVersionId: 'wr-draft-1', drafts: [{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }] });
    open('/film/example/script/pier');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit shot pier' }));
    const text = screen.getByLabelText('Shot pier text');
    fireEvent.change(text, { target: { value: text.value.replace('drifts', 'docks') } });
    fireEvent.click(screen.getByRole('tab', { name: /Shots/ }));
    expect(screen.getByRole('button', { name: 'Stills for shots without a picture (1)' })).toBeDisabled();
    expect(screen.getByText('Save the script before rendering stills.')).toBeInTheDocument();
    expect(previewFilmStills).not.toHaveBeenCalled();
  });
});


import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VideoTimelineSource from './VideoTimelineSource';
import useSourceMonitor from './useSourceMonitor.js';
import { insertSyncImpact, planSourceEdit } from '../../lib/videoTimelineSourceEdit.js';
import * as captionSearch from '../../lib/captionSearch.js';
import * as videoTimelineModel from '../../lib/videoTimelineModel';

const take = { id: 'take-1', filename: 'take 1.mp4', prompt: 'A ferry leaves', fps: 24, numFrames: 288 };
const placed = { id: 'clip-1', filename: 'clip.mp4', fps: 24, numFrames: 240 };
const lanes = {
  segments: [{ _key: 'a', type: 'clip', clipId: 'clip-1', inSec: 0, outSec: 10 }],
  overlays: [{ startSec: 5, durationSec: 1 }], audio: { tracks: [{ startSec: 0, durationSec: 9 }] },
};

let monitor;
function setup({ clip = take, options, apply = vi.fn(async () => null) } = {}) {
  const onStart = vi.fn();
  const onLoadSaved = vi.fn();
  const playersRef = { current: { stopCut: vi.fn() } };
  const sourceEdit = {
    plan: vi.fn((mode, source, playheadSec) => {
      const plan = planSourceEdit({ mode, source, playheadSec, segments: lanes.segments, metaFor: () => placed });
      return plan.reason ? plan : {
        ...plan, split: plan.split && 'Harbor', replaced: plan.replaced.map(({ sec }) => ({ name: 'Harbor', sec })), sync: insertSyncImpact(lanes, plan.startSec), attached: { moved: 0, asked: 0 },
      };
    }),
    apply,
  };
  function Harness() {
    monitor = useSourceMonitor();
    if (!monitor.source) return null;
    return (
      <VideoTimelineSource
        key={monitor.source.clip.id} source={monitor.source} onMark={monitor.markSource} onClose={monitor.closeSource} onStart={onStart}
        playersRef={playersRef} playheadRef={{ current: 4 }} sourceEdit={sourceEdit} metaFor={() => placed} onLoadSaved={onLoadSaved}
      />
    );
  }
  const view = render(<Harness />);
  act(() => monitor.openSource(clip, options));
  return { ...view, onStart, onLoadSaved, playersRef, sourceEdit, video: screen.getByLabelText(/^Source picture of/) };
}
const button = (name) => screen.getByRole('button', { name });
const press = (key, target = document.body, init = {}) => fireEvent.keyDown(target, { key, ...init });
const seekTo = (sec) => fireEvent.change(screen.getByRole('slider', { name: 'Source position' }), { target: { value: String(sec) } });
const marks = () => [monitor.source.inSec, monitor.source.outSec];

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

it('marks 2 s to 5 s with the buttons, shows the range, and clears it', () => {
  const { video } = setup();
  expect(video).toHaveAttribute('src', '/data/videos/take%201.mp4');
  expect(screen.getByText('Range 12.00s, the whole take')).toBeInTheDocument();
  seekTo(2);
  // The middle of the frame, so rounding cannot show the one before it.
  expect(video.currentTime).toBeCloseTo(2 + 0.5 / 24, 9);
  fireEvent.click(button('Mark In'));
  seekTo(5);
  expect(screen.getByText(/frame 120/)).toBeInTheDocument();
  fireEvent.click(button('Mark Out'));
  expect(marks()).toEqual([2, 5]);
  expect(screen.getByText('Range 3.00s')).toBeInTheDocument();
  expect(screen.getByRole('spinbutton', { name: 'Source In (s)' })).toHaveValue(2);
  fireEvent.click(button('Clear'));
  expect(marks()).toEqual([null, null]);
  // At the end there is no frame to stand on: Out is then the length of the take.
  seekTo(12);
  fireEvent.click(button('Mark Out'));
  expect(marks()).toEqual([null, 12]);
});

it('steps, shuttles and marks from the keyboard, but not while a time is typed or with a modifier', async () => {
  const { video, onStart } = setup();
  for (let i = 0; i < 3; i++) press('.');
  press(',');
  press('i');
  expect(monitor.source.inSec).toBeCloseTo(2 / 24, 9);

  press('l');
  expect(onStart).toHaveBeenCalledOnce();
  expect(video.playbackRate).toBe(1);
  press('l');
  expect(video.playbackRate).toBe(2);
  expect(screen.getByText('2×')).toBeInTheDocument();
  press('k');
  expect(button('Play source')).toBeInTheDocument();

  const out = screen.getByRole('spinbutton', { name: 'Source Out (s)' });
  press('o', out);
  press('o', document.body, { ctrlKey: true });
  expect(monitor.source.outSec).toBeNull();
  await userEvent.clear(out);
  await userEvent.type(out, '5{Enter}');
  expect(monitor.source.outSec).toBe(5);

  // Space is the cut's, except while the keyboard is in the monitor.
  press(' ', document.body, { code: 'Space' });
  expect(button('Play source')).toBeInTheDocument();
  press(' ', screen.getByRole('slider', { name: 'Source position' }), { code: 'Space' });
  expect(button('Pause source')).toBeInTheDocument();
});

it('rewinds by stepping the paused video, and stops at the start', () => {
  const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  const { video } = setup();
  seekTo(1);
  fireEvent.click(button('Rewind'));
  act(() => requestFrame.mock.lastCall[0](1500));
  expect(video.currentTime).toBeCloseTo(0.5 + 0.5 / 24, 6);
  expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
  act(() => requestFrame.mock.lastCall[0](3000));
  expect(video.currentTime).toBe(0);
  expect(button('Play source')).toBeInTheDocument();
});

it('shows what an insert changes, and Cancel leaves the cut alone', async () => {
  const { sourceEdit, playersRef } = setup({ options: { inSec: 2, outSec: 5 } });
  const user = userEvent.setup();
  button('Insert…').focus();
  await user.keyboard('{Enter}');
  expect(playersRef.current.stopCut).toHaveBeenCalled();
  const panel = screen.getByRole('group', { name: 'Insert preview' });
  expect(panel).toHaveTextContent('Adds 3.00s at 0:04.00, inside “Harbor”. The cut goes from 0:10.00 to 0:13.00.');
  expect(panel).toHaveTextContent('Sync: 1 overlay and 1 audio track after 0:04.00 will not move. The picture there moves 3.00s later.');
  const edges = within(panel).getAllByRole('img');
  expect(edges).toHaveLength(6);
  const firstOfTake = within(panel).getByRole('img', { name: 'After, first picture after cut 1' }).querySelector('video');
  fireEvent.loadedMetadata(firstOfTake);
  expect(firstOfTake).toHaveAttribute('src', '/data/videos/take%201.mp4');
  expect(firstOfTake.currentTime).toBeCloseTo(2 + 0.5 / 24, 9);
  // The keyboard goes to the preview, not to the button that applies it.
  expect(panel).toHaveFocus();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('group', { name: 'Insert preview' })).toBeNull();
  expect(button('Insert…')).toHaveFocus();
  expect(sourceEdit.apply).not.toHaveBeenCalled();
});

it('applies once, says what it did, and drops a preview whose marks changed', async () => {
  const { sourceEdit } = setup({ options: { inSec: 2, outSec: 5 } });
  fireEvent.click(screen.getByRole('checkbox', { name: /Picture only/ }));
  fireEvent.click(button('Overwrite…'));
  expect(sourceEdit.plan).toHaveBeenLastCalledWith('overwrite', expect.objectContaining({ clip: take, inSec: 2, outSec: 5, pictureOnly: true }), 4);
  expect(screen.getByText(/^Replaces 0:04\.00 to 0:07\.00: 3\.00s of “Harbor”\. The cut stays 0:10\.00 long\.$/)).toBeInTheDocument();
  act(() => monitor.markSource({ outSec: 6 }));
  expect(screen.queryByRole('group', { name: 'Overwrite preview' })).toBeNull();

  fireEvent.click(button('Overwrite…'));
  fireEvent.click(button('Overwrite picture'));
  expect(button('Checking…')).toBeDisabled();
  expect(await screen.findByText('Overwrote 4.00s at 0:04.00. Undo takes it back.')).toBeInTheDocument();
  expect(sourceEdit.apply).toHaveBeenCalledOnce();
});

it('withdraws an apply when the marks change or the monitor closes while it is checked', async () => {
  const results = [];
  let release;
  const apply = vi.fn(async (_plan, _playhead, isCurrent) => {
    await new Promise((resolve) => { release = resolve; });
    results.push(isCurrent());
    return isCurrent() ? null : { canceled: true };
  });
  setup({ options: { inSec: 2, outSec: 5 }, apply });
  fireEvent.click(button('Insert…'));
  fireEvent.click(button('Insert picture'));
  act(() => monitor.markSource({ outSec: 6 }));
  await act(async () => release());
  expect(screen.queryByText(/^Inserted/)).toBeNull();

  fireEvent.click(button('Insert…'));
  fireEvent.click(button('Insert picture'));
  act(() => monitor.closeSource());
  await act(async () => release());
  expect(results).toEqual([false, false]);
});

it('offers the saved version when the cut changed elsewhere', async () => {
  const { onLoadSaved } = setup({ options: { inSec: 2, outSec: 5 }, apply: async () => ({ reason: 'This cut was changed outside this page.', outdated: true }) });
  fireEvent.click(button('Insert…'));
  fireEvent.click(button('Insert picture'));
  fireEvent.click(await screen.findByRole('button', { name: 'Load saved version' }));
  expect(screen.getByText('This cut was changed outside this page.')).toBeInTheDocument();
  expect(onLoadSaved).toHaveBeenCalledOnce();
});

it('names why a range or an edit is not possible', () => {
  setup({ options: { inSec: 2, outSec: 9 } });
  fireEvent.click(button('Overwrite…'));
  expect(screen.getByText(/The range is 7\.00s, and the cut has 6\.00s after the playhead/)).toBeInTheDocument();
  act(() => monitor.markSource({ outSec: 15 }));
  expect(screen.getByText('Out is past the end of the take, 12.00s.')).toBeInTheDocument();
  expect(button('Insert…')).toBeDisabled();
  act(() => monitor.markSource({ inSec: 5, outSec: 5 }));
  expect(screen.getByText('Out must be at least one frame after In.')).toBeInTheDocument();
});

it('waits for the length of a take without one, and offers Retry for a file that does not load', async () => {
  const { video } = setup({ clip: { id: 'upload', filename: 'upload.mp4', prompt: 'Upload' } });
  expect(screen.getByText(/The length of this take is not known/)).toBeInTheDocument();
  expect(button('Insert…')).toBeDisabled();
  Object.defineProperty(video, 'duration', { configurable: true, value: 8 });
  fireEvent.loadedMetadata(video);
  await waitFor(() => expect(button('Insert…')).toBeEnabled());
  expect(screen.getByText('Range 8.00s, the whole take')).toBeInTheDocument();

  video.load = vi.fn();
  fireEvent.error(video);
  expect(screen.getByText(/This video file did not load/)).toBeInTheDocument();
  expect(button('Overwrite…')).toBeDisabled();
  fireEvent.click(button('Retry'));
  expect(video.load).toHaveBeenCalledOnce();
});

it('shows the frame Match Frame asked for, again once the file has loaded', () => {
  const { video } = setup({ options: { atSec: 3, matchedSec: 7 } });
  expect(screen.getByText(/Opened from 0:07\.00 in the cut/)).toHaveTextContent('for reading only');
  video.currentTime = 0;
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBeCloseTo(3 + 0.5 / 24, 9);
});

const SRT = '1\n00:00:02,020 --> 00:00:03,500\nbut as sophisticated\n\n2\n00:00:03,600 --> 00:00:05,010\nas these systems\n';
const openDialogue = () => fireEvent.click(screen.getByText('Search dialogue'));
const attachCaptions = async () => {
  openDialogue();
  await userEvent.upload(screen.getByLabelText('Attach caption file'), new File([SRT], 'talk.srt'));
  return screen.findByRole('searchbox', { name: 'Words spoken' });
};

it('marks a phrase that runs across two captions on whole frames, and leaves the cut alone', async () => {
  const { video, sourceEdit } = setup();
  await userEvent.type(await attachCaptions(), 'Sophisticated, as these');
  await userEvent.click(button('Seek to 0:02.02'));
  expect(video.currentTime).toBeCloseTo(2 + 0.5 / 24, 9);
  expect(marks()).toEqual([null, null]);

  seekTo(0);
  await userEvent.click(button('Mark range 0:02.02 to 0:05.01'));
  expect(marks()).toEqual([2, 121 / 24]);
  expect(video.currentTime).toBeCloseTo(2 + 0.5 / 24, 9);
  expect(screen.getByText('Range 3.04s')).toBeInTheDocument();
  expect(sourceEdit.plan).not.toHaveBeenCalled();
  expect(sourceEdit.apply).not.toHaveBeenCalled();
});

it('keeps its shortcuts out of the dialogue search field', async () => {
  setup();
  const field = await attachCaptions();
  await userEvent.type(field, 'jkl io,.');
  expect(field).toHaveValue('jkl io,.');
  expect(marks()).toEqual([null, null]);
  expect(button('Play source')).toBeInTheDocument();
});

it('drops the words, the matches and the caption file with the take they belong to', async () => {
  setup();
  await userEvent.type(await attachCaptions(), 'these systems');
  expect(screen.getByRole('list', { name: 'Dialogue matches' })).toBeInTheDocument();
  act(() => monitor.openSource({ ...take, id: 'take-2', filename: 'take 2.mp4' }));
  openDialogue();
  expect(screen.getByText(/This source has no captions/)).toBeInTheDocument();
  expect(screen.queryByRole('list', { name: 'Dialogue matches' })).toBeNull();
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('searches the captions a take already has, and marks nothing in a file that did not load', async () => {
  const { video } = setup({ clip: { ...take, captionCues: [{ start: 1, end: 2, text: 'Cast off' }] } });
  openDialogue();
  expect(screen.queryByLabelText('Attach caption file')).toBeNull();
  await userEvent.type(screen.getByRole('searchbox', { name: 'Words spoken' }), 'cast off');
  expect(button('Mark range 0:01.00 to 0:02.00')).toBeEnabled();
  fireEvent.error(video);
  expect(button('Mark range 0:01.00 to 0:02.00')).toBeDisabled();
});

it('updates readout across playback and rewind frames without re-rendering the monitor root or dialogue matches', async () => {
  let vfcCallback = null;
  const origRequestVfc = HTMLVideoElement.prototype.requestVideoFrameCallback;
  const origCancelVfc = HTMLVideoElement.prototype.cancelVideoFrameCallback;
  HTMLVideoElement.prototype.requestVideoFrameCallback = vi.fn((cb) => {
    vfcCallback = cb;
    return 1;
  });
  HTMLVideoElement.prototype.cancelVideoFrameCallback = vi.fn(() => {
    vfcCallback = null;
  });

  try {
    const requestFrame = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(1);
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
    vi.spyOn(performance, 'now').mockReturnValue(1000);

    const cues = Array.from({ length: 12 }, (_, i) => ({
      start: i * 0.8 + 0.1,
      end: i * 0.8 + 0.7,
      text: `Harbor line ${i + 1}`,
    }));
    const { video } = setup({ clip: { ...take, captionCues: cues } });
    let paused = true;
    Object.defineProperty(video, 'paused', { configurable: true, get: () => paused });

    openDialogue();
    await userEvent.type(screen.getByRole('searchbox', { name: 'Words spoken' }), 'Harbor line');
    expect(within(screen.getByRole('list', { name: 'Dialogue matches' })).getAllByRole('listitem')).toHaveLength(12);

    // Start forward playback and verify per-frame readout updates trigger zero root/Match renders.
    paused = false;
    fireEvent.play(video);
    expect(vfcCallback).toBeTypeOf('function');

    const rootRenderSpy = vi.spyOn(videoTimelineModel, 'segmentLabel');
    const matchRenderSpy = vi.spyOn(captionSearch, 'captionMarkRange');

    for (let f = 1; f <= 10; f++) {
      const mediaTime = f / 24;
      video.currentTime = mediaTime;
      const cb = vfcCallback;
      act(() => cb(1000 + (f * 1000) / 24, { mediaTime }));
    }

    const slider = screen.getByRole('slider', { name: 'Source position' });
    expect(screen.getByText(/frame 10/)).toBeInTheDocument();
    expect(Number(slider.value)).toBeCloseTo(10 / 24, 6);
    expect(slider).toHaveAttribute('aria-valuetext', '0:00.42');
    expect(rootRenderSpy).not.toHaveBeenCalled();
    expect(matchRenderSpy).not.toHaveBeenCalled();

    // Pause, seek to 2s, start rewind, and verify rewind ticks also trigger zero root/Match renders.
    paused = true;
    fireEvent.pause(video);
    seekTo(2);
    expect(screen.getByText(/frame 48/)).toBeInTheDocument();
    expect(slider).toHaveAttribute('aria-valuetext', '0:02.00');

    fireEvent.click(button('Rewind'));
    rootRenderSpy.mockClear();
    matchRenderSpy.mockClear();

    act(() => requestFrame.mock.lastCall[0](1250));
    act(() => requestFrame.mock.lastCall[0](1500));
    expect(screen.getByText(/frame 36/)).toBeInTheDocument();
    expect(Number(slider.value)).toBeCloseTo(1.5, 6);
    expect(slider).toHaveAttribute('aria-valuetext', '0:01.50');
    expect(rootRenderSpy).not.toHaveBeenCalled();
    expect(matchRenderSpy).not.toHaveBeenCalled();

    // Discrete monitor toggles (Picture only) should not re-render unchanged dialogue matches.
    fireEvent.click(screen.getByRole('checkbox', { name: /Picture only/ }));
    expect(matchRenderSpy).not.toHaveBeenCalled();

    // Frame step and dialogue Seek click update timecode, frame counter, slider value, and aria-valuetext.
    fireEvent.click(button('Pause source'));
    press('.');
    expect(screen.getByText(/frame 37/)).toBeInTheDocument();
    expect(Number(slider.value)).toBeCloseTo(37 / 24, 6);

    fireEvent.click(button('Seek to 0:00.10'));
    expect(screen.getByText(/frame 2/)).toBeInTheDocument();
    expect(Number(slider.value)).toBeCloseTo(2 / 24, 6);
    expect(slider).toHaveAttribute('aria-valuetext', '0:00.08');
  } finally {
    if (origRequestVfc === undefined) delete HTMLVideoElement.prototype.requestVideoFrameCallback;
    else HTMLVideoElement.prototype.requestVideoFrameCallback = origRequestVfc;
    if (origCancelVfc === undefined) delete HTMLVideoElement.prototype.cancelVideoFrameCallback;
    else HTMLVideoElement.prototype.cancelVideoFrameCallback = origCancelVfc;
  }
});

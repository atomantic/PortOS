import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import VideoTimelineSourceDialogue from './VideoTimelineSourceDialogue';
import { CAPTION_FILE_MAX_BYTES } from '../../lib/captionCues.js';
import { shouldIgnoreGlobalKey } from '../../lib/a11yKeyboard';

const SRT = '1\n00:00:10,000 --> 00:00:12,500\nbut as sophisticated\n\n2\n00:00:12,600 --> 00:00:14,000\nas these systems\n';
const take = { id: 'take-1', durationSec: 60, fps: 24 };

afterEach(() => vi.unstubAllGlobals());

function setup(source = take) {
  const onSeek = vi.fn();
  const onMark = vi.fn();
  const view = render(<VideoTimelineSourceDialogue source={source} onSeek={onSeek} onMark={onMark} />);
  const show = (next) => view.rerender(<VideoTimelineSourceDialogue source={next} onSeek={onSeek} onMark={onMark} />);
  fireEvent.click(screen.getByText('Search dialogue'));
  return { ...view, show, onSeek, onMark };
}
const captionFile = (text = SRT, name = 'talk.srt') => new File([text], name);
const pick = (file) => fireEvent.change(document.querySelector('input[type="file"]'), { target: { files: [file] } });
const field = () => screen.getByRole('searchbox', { name: 'Words spoken' });
const type = (value) => fireEvent.change(field(), { target: { value } });
const attach = async (file) => {
  pick(file ?? captionFile());
  return screen.findByRole('searchbox', { name: 'Words spoken' });
};

it('says captions are unavailable, takes a local file without a request, then seeks and marks a phrase across cues', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  const { onSeek, onMark } = setup();
  expect(screen.getByText(/This source has no captions/)).toBeInTheDocument();
  expect(screen.queryByRole('searchbox')).toBeNull();

  await user.upload(screen.getByLabelText('Attach caption file'), captionFile());
  await user.type(await screen.findByRole('searchbox', { name: 'Words spoken' }), 'sophisticated, AS these');
  const matches = screen.getByRole('list', { name: 'Dialogue matches' });
  expect(within(matches).getByText('0:10.00 to 0:14.00')).toBeInTheDocument();
  expect(within(matches).getByText('as these systems')).toBeInTheDocument();
  expect(screen.getByText('1 match')).toHaveAttribute('role', 'status');

  await user.tab();
  expect(screen.getByRole('button', { name: 'Seek to 0:10.00' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(onSeek).toHaveBeenLastCalledWith(10);
  expect(onMark).not.toHaveBeenCalled();
  await user.tab();
  await user.keyboard(' ');
  expect(onMark).toHaveBeenCalledExactlyOnceWith({ inSec: 10, outSec: 14 });
  expect(screen.getByText('Marked 0:10.00 to 0:14.00. The cut did not change.')).toHaveAttribute('role', 'status');
  expect(fetch).not.toHaveBeenCalled();
});

it('keeps typed letters and Space in the search field away from global shortcuts', async () => {
  setup();
  const input = await attach();
  for (const key of ['j', 'i', ' ']) expect(shouldIgnoreGlobalKey({ key, target: input })).toBe(true);
});

it('searches the captions the source already has and offers no file', () => {
  setup({ ...take, cues: [{ start: 1, end: 2, text: '<b>hello there</b>' }, { start: 3, end: 1, text: 'reversed' }] });
  expect(screen.getByText('Searching the captions of this source.')).toBeInTheDocument();
  expect(screen.getByText(/1 caption of this source cannot be used/)).toBeInTheDocument();
  expect(document.querySelector('input[type="file"]')).toBeNull();
  type('hello there');
  expect(screen.getByText('hello there')).toBeInTheDocument();
});

it('reads the source’s own .vtt file, and offers a file when that fails or is on another host', async () => {
  const fetch = vi.fn(async () => ({ ok: true, text: async () => 'WEBVTT\n\n00:01.000 --> 00:02.000\nfrom the record' }));
  vi.stubGlobal('fetch', fetch);
  const { show } = setup({ ...take, captionSrc: '/data/videos/take.vtt' });
  await screen.findByText('Searching the captions of this source.');
  type('from the record');
  expect(screen.getByText('1 match')).toBeInTheDocument();

  show({ ...take, id: 'take-2', captionSrc: '//elsewhere.example/take.vtt' });
  fireEvent.click(screen.getByText('Search dialogue'));
  expect(await screen.findByRole('alert')).toHaveTextContent('did not load');
  expect(screen.getByLabelText('Attach caption file')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledOnce();
});

it('explains a bad or oversize file and keeps the one already attached', async () => {
  setup();
  await attach();
  pick(captionFile('1\n00:00:05,000 --> 00:00:01,000\nx', 'bad.srt'));
  expect(await screen.findByRole('alert')).toHaveTextContent('bad.srt: Line 2: the cue must end after it starts.');
  expect(screen.getByText(/Searching talk\.srt/)).toBeInTheDocument();
  const big = captionFile(SRT, 'big.srt');
  Object.defineProperty(big, 'size', { value: CAPTION_FILE_MAX_BYTES + 1 });
  pick(big);
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('larger than 2 MB'));
  fireEvent.click(screen.getByRole('button', { name: 'Remove caption file' }));
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByLabelText('Attach caption file')).toHaveFocus();
});

it('clears the query and file on another source, and a late read cannot reach it', async () => {
  const { show } = setup();
  await attach();
  type('systems');
  show({ ...take, id: 'take-2' });
  expect(screen.queryByRole('searchbox')).toBeNull();
  expect(screen.queryByRole('list', { name: 'Dialogue matches' })).toBeNull();

  fireEvent.click(screen.getByText('Search dialogue'));
  let finish;
  const slow = captionFile();
  slow.text = () => new Promise((resolve) => { finish = resolve; });
  pick(slow);
  show({ ...take, id: 'take-3' });
  await act(async () => finish(SRT));
  expect(screen.getByText(/This source has no captions/)).toBeInTheDocument();
  expect(screen.queryByRole('searchbox')).toBeNull();
});

it('lets a later file win over an earlier one still being read', async () => {
  setup();
  let finish;
  const slow = captionFile(SRT, 'slow.srt');
  slow.text = () => new Promise((resolve) => { finish = resolve; });
  pick(slow);
  await attach(captionFile(SRT, 'quick.srt'));
  await act(async () => finish(SRT));
  expect(screen.getByText(/Searching quick\.srt/)).toBeInTheDocument();
});

it('refuses a mark while the length is unknown, and says when a range is clipped or outside', async () => {
  const unknown = { ...take, durationSec: null };
  const { show, onSeek, onMark } = setup(unknown);
  await attach();
  type('as these');
  const mark = () => screen.getByRole('button', { name: 'Mark range 0:12.60 to 0:14.00' });
  expect(mark()).toBeDisabled();
  expect(mark()).toHaveAccessibleDescription(/length of this source is not known/);
  fireEvent.click(screen.getByRole('button', { name: 'Seek to 0:12.60' }));
  expect(onSeek).toHaveBeenLastCalledWith(12.6);

  show({ ...take, durationSec: 13 });
  expect(screen.getByText(/Out is clipped to 0:13\.00/)).toBeInTheDocument();
  fireEvent.click(mark());
  expect(onMark).toHaveBeenLastCalledWith({ inSec: 302 / 24, outSec: 13 });

  show({ ...take, durationSec: 5 });
  expect(screen.getByText(/Less than one frame/)).toBeInTheDocument();
  expect(mark()).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Seek to 0:12.60' })).toBeDisabled();
});

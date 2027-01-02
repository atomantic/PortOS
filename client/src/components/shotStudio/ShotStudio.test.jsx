import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import ShotTakeBin from './ShotTakeBin.jsx';
import ShotClipTimingBar from './ShotClipTimingBar.jsx';
import ShotPreviewPlayer from './ShotPreviewPlayer.jsx';

describe('ShotTakeBin', () => {
  const takes = [
    { key: 'f1', name: 'Opening frame', src: '/data/images/f1.png', video: false, active: true, previewing: true, review: 'approved', raw: { id: 'f1' } },
    { key: 'c1', name: 'Wide clip', src: '/data/videos/c1.mp4', video: true, active: false, previewing: false, review: null, durationSec: 6, raw: { id: 'c1' } },
    { key: 'c2', name: 'Bad clip', src: '/data/videos/c2.mp4', video: true, active: false, previewing: false, review: 'rejected', raw: { id: 'c2' } },
  ];

  it('filters by All/Frames/Clips, badges Active, previews on click, and commits on double-click', () => {
    const onPreview = vi.fn();
    const onUse = vi.fn();
    render(
      <ShotTakeBin
        takes={takes}
        onPreview={onPreview}
        onUse={onUse}
        isUseDisabled={(item) => item.review === 'rejected'}
      />,
    );

    expect(screen.getByRole('button', { name: /All · 3/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('In cut')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /Clips · 2/ }));
    expect(screen.queryByRole('button', { name: /Opening frame/ })).not.toBeInTheDocument();

    const clipBtn = screen.getByRole('button', { name: /Wide clip/ });
    fireEvent.click(clipBtn);
    expect(onPreview).toHaveBeenCalledWith(expect.objectContaining({ key: 'c1' }));

    fireEvent.doubleClick(clipBtn);
    expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ key: 'c1' }));

    // Rejected take cannot be committed on double-click when disabled.
    const badBtn = screen.getByRole('button', { name: /Bad clip/ });
    fireEvent.doubleClick(badBtn);
    expect(onUse).toHaveBeenCalledTimes(1);
  });

  it('shows queued and running clips in All and Clips, never as selectable saved takes', () => {
    const onPreview = vi.fn();
    const onUse = vi.fn();
    const job = { jobId: 'pending', status: 'queued' };
    const view = (jobs, items = takes) => <ShotTakeBin takes={items} pendingClips={jobs} onPreview={onPreview} onUse={onUse} />;
    const { rerender } = render(view([job, job]));
    expect(screen.getByRole('button', { name: 'All · 4' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Frames · 1' })).toBeVisible();
    expect(screen.getAllByText('Clip queued')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /Clip queued/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Frames · 1' }));
    expect(screen.queryByText('Clip queued')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Clips · 3' }));
    expect(screen.getByText('Clip queued')).toBeVisible();
    rerender(view([{ ...job, status: 'running' }]));
    expect(screen.getByText('Clip rendering')).toBeVisible();
    expect(screen.queryByText('Clip queued')).toBeNull();
    rerender(view([], [...takes, { key: 'new', name: 'Finished clip', video: true, src: '/data/videos/new.mp4' }]));
    expect(screen.getByRole('button', { name: 'Clips · 3' })).toBeVisible();
    expect(screen.queryByText('Clip rendering')).toBeNull();
    expect(screen.getByRole('button', { name: /Finished clip/ })).toHaveAttribute('aria-pressed', 'false');
    expect(onPreview).not.toHaveBeenCalled();
    expect(onUse).not.toHaveBeenCalled();
  });

  it('formats clip renderer labels for known models and falls back cleanly for unknown IDs', () => {
    const labeledTakes = [
      { key: 'g1', name: 'Grok take', src: '/data/videos/g1.mp4', video: true, rendererLabel: 'grok' },
      { key: 'g2', name: 'Gemini take', src: '/data/videos/g2.mp4', video: true, rendererLabel: 'gemini:gemini-omni-1.2-flash' },
      { key: 'g3', name: 'Veo take', src: '/data/videos/g3.mp4', video: true, rendererLabel: 'google:veo-3.1-generate-001' },
      { key: 'g4', name: 'Higgsfield take', src: '/data/videos/g4.mp4', video: true, rendererLabel: 'higgsfield:bytedance/seedance-2.5/image-to-video' },
      { key: 'g5', name: 'Runway take', src: '/data/videos/g5.mp4', video: true, rendererLabel: 'runway:gen4.5' },
      { key: 'g6', name: 'Vivix take', src: '/data/videos/g6.mp4', video: true, rendererLabel: 'vivix:vivix-w1.2' },
      { key: 'g7', name: 'Local take', src: '/data/videos/g7.mp4', video: true, rendererLabel: 'ltx25_mlx_q8' },
    ];
    render(<ShotTakeBin takes={labeledTakes} />);
    expect(screen.getByText('Grok')).toHaveAttribute('title', 'grok');
    expect(screen.getByText('Gemini Omni 1.2 Flash')).toHaveAttribute('title', 'gemini:gemini-omni-1.2-flash');
    expect(screen.getByText('Google Veo · Veo 3.1')).toHaveAttribute('title', 'google:veo-3.1-generate-001');
    expect(screen.getByText('Higgsfield · Seedance 2.5')).toHaveAttribute('title', 'higgsfield:bytedance/seedance-2.5/image-to-video');
    expect(screen.getByText('Runway Gen-4.5')).toHaveAttribute('title', 'runway:gen4.5');
    expect(screen.getByText('Vivix W1.2')).toHaveAttribute('title', 'vivix:vivix-w1.2');
    expect(screen.getByText('ltx25_mlx_q8')).toHaveAttribute('title', 'ltx25_mlx_q8');
  });
});

describe('ShotTakeBin frame columns', () => {
  it('names a frame that is the start or the end, and puts a view of frames alone in columns', () => {
    const frame = (key, roles) => ({ key, name: key, src: `/data/images/${key}.png`, video: false, roles });
    const takes = [frame('Dusk', ['start']), frame('Night', ['end']), frame('Noon', []), { key: 'c', name: 'Wide clip', src: '/data/videos/c.mp4', video: true, roles: [] }];
    const { rerender } = render(<ShotTakeBin takes={takes} />);
    expect(screen.queryByRole('region', { name: 'Start frames' })).toBeNull();
    expect(screen.getByText('Start')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Frames · 3/ }));
    const inColumn = (name) => within(screen.getByRole('region', { name })).queryAllByRole('button').map((button) => button.title);
    expect([inColumn('Start frames'), inColumn('End frames'), inColumn('Unused frames')]).toEqual([['Dusk'], ['Night'], ['Noon']]);
    // One still can be both, and a missing one is said.
    rerender(<ShotTakeBin takes={[frame('Dusk', ['start', 'end'])]} />);
    expect([inColumn('Start frames'), inColumn('End frames')]).toEqual([['Dusk'], ['Dusk']]);
    expect(screen.getByText('No unused frames')).toBeVisible();
  });
});

describe('ShotClipTimingBar', () => {
  it('supports frame stepping, Set In here, Speed, Reverse, and shortfall overhang detection', () => {
    const onChangeStartSec = vi.fn();
    const onChangeSpeedFps = vi.fn();
    const onChangeReverse = vi.fn();
    const onChangeMirror = vi.fn();
    const onChangeHoldLastFrame = vi.fn();

    render(
      <ShotClipTimingBar
        clipSec={5}
        shotSec={4}
        startSec={2}
        speedFps={0}
        reverse={false}
        mirror={false}
        holdLastFrame={false}
        playheadSec={1.5}
        onChangeStartSec={onChangeStartSec}
        onChangeSpeedFps={onChangeSpeedFps}
        onChangeReverse={onChangeReverse}
        onChangeMirror={onChangeMirror}
        onChangeHoldLastFrame={onChangeHoldLastFrame}
      />,
    );

    expect(screen.getByTestId('clip-window-scrubber')).toBeInTheDocument();
    expect(screen.getByTestId('clip-window-overhang')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Starting at 2 s, the clip runs out 1 s before the shot ends');

    fireEvent.click(screen.getByRole('button', { name: 'Step clip start forward 1 frame' }));
    expect(onChangeStartSec).toHaveBeenLastCalledWith(2.042);

    fireEvent.click(screen.getByRole('button', { name: /Set In here/ }));
    expect(onChangeStartSec).toHaveBeenLastCalledWith(1.5);

    fireEvent.click(screen.getByRole('button', { name: 'Play clip faster' }));
    expect(onChangeSpeedFps).toHaveBeenCalledWith(1);

    fireEvent.click(screen.getByLabelText('Reverse'));
    expect(onChangeReverse).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByLabelText('Mirror'));
    expect(onChangeMirror).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByLabelText('Hold last frame'));
    expect(onChangeHoldLastFrame).toHaveBeenCalledWith(true);
  });

  it('scales source requirement by speed when computing shortfall', () => {
    // At 36 fps (1.5x), a 4s shot consumes 6s of a 5s source clip -> short by 1/1.5 = 0.67s.
    render(
      <ShotClipTimingBar
        clipSec={5}
        shotSec={4}
        startSec={0}
        speedFps={12}
        onChangeStartSec={vi.fn()}
        onChangeSpeedFps={vi.fn()}
      />,
    );
    expect(screen.getByRole('spinbutton', { name: 'Speed' })).toHaveValue(36);
    expect(screen.getByTestId('clip-speed-readout')).toHaveTextContent('fps (1.5×)');
    expect(screen.getByRole('status')).toHaveTextContent('runs out 0.67 s before the shot ends');
  });

  it('sets a reversed clip In from the frame on screen, so the shot opens on it', () => {
    const onChangeStartSec = vi.fn();
    render(<ShotClipTimingBar clipSec={12} shotSec={4} startSec={0} reverse playheadSec={6} onChangeStartSec={onChangeStartSec} />);
    fireEvent.click(screen.getByRole('button', { name: /Set In here/ }));
    expect(onChangeStartSec).toHaveBeenCalledExactlyOnceWith(2.042);
  });

  it('saves a speed once from the menu, and takes a typed frame rate', () => {
    const onChangeSpeedFps = vi.fn();
    render(<ShotClipTimingBar onChangeSpeedFps={onChangeSpeedFps} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Speed preset' }), { target: { value: '-12' } });
    expect(onChangeSpeedFps).toHaveBeenCalledExactlyOnceWith(-12);

    const fps = screen.getByRole('spinbutton', { name: 'Speed' });
    fireEvent.change(fps, { target: { value: '48' } });
    fireEvent.blur(fps);
    expect(onChangeSpeedFps).toHaveBeenLastCalledWith(24);
    fireEvent.change(fps, { target: { value: '' } });
    fireEvent.blur(fps);
    expect(onChangeSpeedFps).toHaveBeenCalledTimes(2);
  });

  // An 8 s track drawn 800 px wide: 100 px is one second.
  const drag = (fromX, toX) => {
    screen.getByTestId('clip-window-scrubber').getBoundingClientRect = () => ({ left: 0, width: 800 });
    const handle = screen.getByTestId('clip-window-handle');
    const at = (clientX) => ({ pointerId: 1, clientX });
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, ...at(fromX) }));
    fireEvent(handle, new MouseEvent('pointermove', { bubbles: true, ...at(toX) }));
    fireEvent(handle, new MouseEvent('pointerup', { bubbles: true, ...at(toX) }));
  };

  // The live preview moves `startSec` mid-drag, as the Film editor does; the release must still save.
  function PreviewingBar({ onSave, onPreview, ...props }) {
    const [startSec, setStartSec] = useState(props.startSec);
    return (
      <ShotClipTimingBar {...props} startSec={startSec} onChangeStartSec={onSave}
        onPreviewStartSec={(next, fileSec) => { setStartSec(next); onPreview?.(next, fileSec); }} />
    );
  }

  it('draws and drags a reversed cut from the file end, previewing the frame it opens on', () => {
    const onSave = vi.fn();
    const onPreview = vi.fn();
    render(<PreviewingBar clipSec={8} shotSec={4} startSec={1} offsetFromEnd onSave={onSave} onPreview={onPreview} />);
    // Offset 1 s into the reversed footage is 3 s to 7 s of the file, played downwards.
    expect(screen.getByText('Cut 7s → 3s')).toBeInTheDocument();
    expect(screen.getByTestId('clip-window-handle').style).toMatchObject({ left: '37.5%', right: '12.5%' });

    drag(400, 300);
    expect(onSave).toHaveBeenCalledWith(2);
    // Two seconds into the reversed clip is frame 143 of 192.
    expect(onPreview.mock.lastCall[1]).toBeCloseTo(143 / 24, 5);
  });

  it('reads only the footage after a lead hold, and a drag cannot deepen or silently drop it', () => {
    const onSave = vi.fn();
    render(<PreviewingBar clipSec={8} shotSec={4} startSec={-0.5} minStartSec={-10} onSave={onSave} />);
    expect(screen.getByText('Cut 0s → 3.5s')).toBeInTheDocument();
    drag(100, 100);
    drag(300, 100);
    expect(onSave).not.toHaveBeenCalled();
    drag(100, 125);
    expect(onSave).toHaveBeenCalledWith(-0.25);
  });

  it('drags back to the file start on a shot whose source edit opens later in the clip', () => {
    const onSave = vi.fn();
    render(<PreviewingBar clipSec={8} shotSec={4} startSec={0} inSec={2} minStartSec={-10} onSave={onSave} />);
    drag(400, 300);
    expect(onSave).toHaveBeenCalledWith(-1);
  });

  it('puts the preview back when a drag is cancelled, and never reads a negative file time', () => {
    const onSave = vi.fn();
    const onPreview = vi.fn();
    render(<PreviewingBar clipSec={8} shotSec={4} startSec={10} offsetFromEnd onSave={onSave} onPreview={onPreview} />);
    expect(screen.getByText('Cut 0s → 0s')).toBeInTheDocument();
    screen.getByTestId('clip-window-scrubber').getBoundingClientRect = () => ({ left: 0, width: 800 });
    const handle = screen.getByTestId('clip-window-handle');
    fireEvent(handle, new MouseEvent('pointerdown', { bubbles: true, clientX: 100 }));
    fireEvent(handle, new MouseEvent('pointermove', { bubbles: true, clientX: 500 }));
    fireEvent(handle, new MouseEvent('pointercancel', { bubbles: true }));
    expect(onPreview.mock.lastCall[0]).toBe(10);
    expect(onSave).not.toHaveBeenCalled();
  });

  // The track shrinks as the overhang does; the release must save the frame last previewed.
  it('saves what it previewed when a drag shortens an overhang', () => {
    const onSave = vi.fn();
    const onPreview = vi.fn();
    render(<PreviewingBar clipSec={8} shotSec={4} startSec={5} onSave={onSave} onPreview={onPreview} />);
    drag(600, 400);
    expect(onSave).toHaveBeenCalledWith(onPreview.mock.lastCall[0]);
  });
});

describe('ShotPreviewPlayer', () => {
  const clip = { name: 'Chase', src: '/data/videos/chase.mp4', video: true };

  it('starts a still at shot time zero even when the active video has a later trim', () => {
    const bounds = vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 32, height: 18 });
    try {
      const props = { shotSec: 1, startSec: 4, glitches: [{ atSec: 0, style: 'signal-tune', wholeShot: true }] };
      const { rerender } = render(<ShotPreviewPlayer {...props} take={clip} />);
      rerender(<ShotPreviewPlayer {...props} take={{ src: '/data/images/still.png', name: 'Still' }} />);
      const image = screen.getByRole('img', { name: 'Still' });
      Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 32 }, naturalHeight: { value: 18 } });
      fireEvent.load(image);
      expect(screen.getByTestId('animatic-glitch')).toHaveStyle({ visibility: 'visible' });
    } finally {
      bounds.mockRestore();
    }
  });

  it('cues a timed effect on the paused, speed-adjusted reverse cut and keeps Full source clean', () => {
    const props = { take: clip, shotSec: 3, startSec: 1, speedFps: 12, reverse: true };
    const { rerender } = render(<ShotPreviewPlayer {...props} />);
    const video = screen.getByLabelText('Chase');
    Object.defineProperties(video, { readyState: { value: 2 }, duration: { value: 8 } });
    fireEvent.loadedMetadata(video);
    const glitches = [{ style: 'signal-tune', atSec: 1, lengthSec: 0.5 }];
    rerender(<ShotPreviewPlayer {...props} glitchDraft={{ glitches, index: 0 }} />);
    expect(video.currentTime).toBeCloseTo(5.5 - 1.5 * (1 + 0.5 / 24));
    expect(screen.getByTestId('animatic-glitch')).toBeInTheDocument();
    expect(video).toHaveAttribute('data-ready', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Full source' }));
    expect(screen.queryByTestId('animatic-glitch')).toBeNull();
  });

  it('switches between Cut window and Full source, applies mirror/reverse visuals, and renders audition banner', () => {
    const onBackToActive = vi.fn();
    render(
      <ShotPreviewPlayer
        take={clip}
        shotSec={3}
        startSec={1}
        mirror
        reverse
        audition={{ previewName: 'Chase', activeName: 'Still', onBackToActive }}
      />,
    );

    const video = screen.getByLabelText('Chase');
    expect(video).not.toHaveAttribute('controls');
    expect(video.style.transform).toBe('scaleX(-1)');
    expect(screen.getByText('Reversed')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /Full source/ }));
    expect(video).toHaveAttribute('controls');
    expect(video.style.transform).toBe('');
    expect(screen.queryByText('Reversed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Cut window/ }));
    expect(video.style.transform).toBe('scaleX(-1)');

    expect(screen.getByRole('status')).toHaveTextContent('Previewing Chase · In cut: Still');
    fireEvent.click(screen.getByRole('button', { name: 'Back to cut take' }));
    expect(onBackToActive).toHaveBeenCalledTimes(1);
  });

  it('keeps frame-step, clip start, and timecode controls working in Full source mode while hiding Cut-only controls', () => {
    const onPlayheadChange = vi.fn();
    render(
      <ShotPreviewPlayer
        take={clip}
        shotSec={3}
        startSec={1}
        reverse
        onPlayheadChange={onPlayheadChange}
      />,
    );

    const video = screen.getByLabelText('Chase');
    Object.defineProperties(video, { readyState: { value: 2 }, duration: { value: 8 } });
    fireEvent.loadedMetadata(video);

    // Cut window mode shows Play cut and Loop alongside shared transport controls.
    expect(screen.getByRole('button', { name: 'Play cut' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Loop' })).toBeInTheDocument();

    // Switch to Full source mode: Play cut and Loop hide, shared controls stay visible.
    fireEvent.click(screen.getByRole('button', { name: /Full source/ }));
    expect(screen.queryByRole('button', { name: 'Play cut' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Loop' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Previous preview frame' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next preview frame' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Go to clip start' })).toBeInTheDocument();

    // Set a known playhead position and step forward/backward by 1 frame (1/24 s).
    video.currentTime = 2;
    fireEvent.timeUpdate(video);
    expect(screen.getByText('0:02.00')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next preview frame' }));
    expect(video.currentTime).toBeCloseTo(2 + 1 / 24, 6);
    expect(screen.getByText('0:02.04')).toBeInTheDocument();
    expect(onPlayheadChange).toHaveBeenLastCalledWith(expect.closeTo(2 + 1 / 24, 6));

    fireEvent.click(screen.getByRole('button', { name: 'Previous preview frame' }));
    expect(video.currentTime).toBeCloseTo(2, 6);
    expect(screen.getByText('0:02.00')).toBeInTheDocument();
    expect(onPlayheadChange).toHaveBeenLastCalledWith(expect.closeTo(2, 6));

    // Even with reverse enabled, Go to clip start seeks into the start frame (1 s) in Full source mode.
    fireEvent.click(screen.getByRole('button', { name: 'Go to clip start' }));
    expect(Math.floor(video.currentTime * 24)).toBe(24);
    expect(screen.getByText('0:01.00')).toBeInTheDocument();
    expect(onPlayheadChange).toHaveBeenLastCalledWith(video.currentTime);
  });

  it('clamps jumpToIn and stepFrame to valid bounds when startSec exceeds duration or duration is missing', () => {
    const onPlayheadChange = vi.fn();
    const { rerender } = render(
      <ShotPreviewPlayer take={clip} shotSec={3} startSec={12} onPlayheadChange={onPlayheadChange} />,
    );

    const video = screen.getByLabelText('Chase');
    fireEvent.click(screen.getByRole('button', { name: /Full source/ }));

    // Before metadata loads (duration is null), stepping and jumping avoid NaN.
    fireEvent.click(screen.getByRole('button', { name: 'Next preview frame' }));
    expect(Number.isFinite(video.currentTime)).toBe(true);
    expect(video.currentTime).toBeCloseTo(1 / 24, 6);

    fireEvent.click(screen.getByRole('button', { name: 'Go to clip start' }));
    expect(Math.floor(video.currentTime * 24)).toBe(12 * 24);
    expect(onPlayheadChange).toHaveBeenLastCalledWith(video.currentTime);

    // Once duration (8 s) is known, jumpToIn clamps startSec (12 s) to duration - 0.001.
    Object.defineProperties(video, { readyState: { value: 2 }, duration: { value: 8 } });
    fireEvent.loadedMetadata(video);
    rerender(<ShotPreviewPlayer take={clip} shotSec={3} startSec={12} onPlayheadChange={onPlayheadChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Go to clip start' }));
    expect(video.currentTime).toBeCloseTo(7.999, 6);
    expect(onPlayheadChange).toHaveBeenLastCalledWith(expect.closeTo(7.999, 6));
  });
});

// A start saved with three decimals lies just before its frame for two frames in three, and a sped-up cut opens a little
// after its start, so the cut window opened on the picture before the one that was picked (#28731).
it.each([-12, 0, 12, 24])('opens the cut on the frame that was on screen when Set In here was pressed (%i fps faster)', (speedFps) => {
  const onChangeStartSec = vi.fn();
  function Studio() {
    const [startSec, setStartSec] = useState(0);
    const [playheadSec, setPlayheadSec] = useState(null);
    onChangeStartSec.mockImplementation(setStartSec);
    return (
      <>
        <ShotPreviewPlayer take={{ name: 'Walk', src: '/data/videos/walk.mp4', video: true }} shotSec={2} startSec={startSec} speedFps={speedFps} onPlayheadChange={setPlayheadSec} />
        <ShotClipTimingBar clipSec={8} shotSec={2} startSec={startSec} speedFps={speedFps} playheadSec={playheadSec} onChangeStartSec={onChangeStartSec} />
      </>
    );
  }
  render(<Studio />);
  const video = screen.getByLabelText('Walk');
  Object.defineProperties(video, { readyState: { value: 4 }, duration: { value: 8 } });
  fireEvent.loadedMetadata(video);
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const onScreen = () => Math.floor(video.currentTime * 24);
  for (const frame of [11, 25, 37]) {
    press('Full source');
    video.currentTime = (frame - 1) / 24;
    press('Next preview frame');
    press('Set In here');
    press('Cut window');
    expect(onScreen()).toBe(frame);
    // The cut window is on the same frame, so the same button has nothing to change.
    press('Set In here');
    expect(onScreen()).toBe(frame);
    press('Next preview frame');
    press('Go to clip start');
    expect(onScreen()).toBe(frame);
  }
  expect(onChangeStartSec.mock.calls.map(([sec]) => sec)).toEqual([11, 25, 37].map((frame) => Math.round((frame - (speedFps > 0 ? 1 : 0)) / 24 * 1000) / 1000));
});

describe('Shot length in the clip timing bar', () => {
  const lengthOf = (props = {}) => ({
    scope: 'film', onScope: vi.fn(), filmSec: 60, nextId: '19', minSec: 0.1, maxSec: 3600, blocked: null, keepBlocked: null, onChange: vi.fn(), ...props,
  });
  const bar = (shotLength, props = {}) => render(
    <ShotClipTimingBar clipSec={8} shotSec={4} startSec={1} onChangeStartSec={vi.fn()} shotLength={shotLength} {...props} />,
  );
  // An 8 s track drawn 800 px wide: 100 px is one second.
  const dragEnd = (fromX, toX) => {
    screen.getByTestId('clip-window-scrubber').getBoundingClientRect = () => ({ left: 0, width: 800 });
    const handle = screen.getByTestId('clip-window-end');
    for (const [type, clientX] of [['pointerdown', fromX], ['pointermove', toX], ['pointerup', toX]]) {
      fireEvent(handle, Object.assign(new MouseEvent(type, { bubbles: true, clientX }), { pointerId: 1 }));
    }
  };

  it('takes a typed length, steps by a frame, and ignores a blank field', () => {
    const shotLength = lengthOf();
    bar(shotLength);
    const input = screen.getByLabelText('Shot length', { selector: 'input' });
    fireEvent.change(input, { target: { value: '5.5' } });
    fireEvent.blur(input);
    expect(shotLength.onChange).toHaveBeenLastCalledWith(5.5);
    fireEvent.click(screen.getByRole('button', { name: 'Shorten shot 1 frame' }));
    expect(shotLength.onChange).toHaveBeenLastCalledWith(95 / 24);
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(shotLength.onChange).toHaveBeenCalledTimes(2);
  });

  it('stops a typed length where the next shot has nothing left to give', () => {
    const shotLength = lengthOf({ scope: 'next', maxSec: 6.9 });
    bar(shotLength);
    const input = screen.getByLabelText('Shot length', { selector: 'input' });
    fireEvent.change(input, { target: { value: '30' } });
    fireEvent.blur(input);
    expect(shotLength.onChange).toHaveBeenCalledWith(6.9);
  });

  it('drags the end of the cut, no further than the footage reaches', () => {
    const shotLength = lengthOf();
    bar(shotLength);
    dragEnd(500, 400);
    expect(shotLength.onChange).toHaveBeenLastCalledWith(3);
    dragEnd(500, 900);
    expect(shotLength.onChange).toHaveBeenLastCalledWith(7);
    dragEnd(500, 500);
    expect(shotLength.onChange).toHaveBeenCalledTimes(2);
  });

  it('ends the shot on the previewed frame at the clip speed', () => {
    const shotLength = lengthOf();
    // Frame 71 of the file is on screen; from 1 s that is 48 source frames, 1 s of shot at 2x.
    bar(shotLength, { playheadSec: 71 / 24, speedFps: 24 });
    fireEvent.click(screen.getByRole('button', { name: 'Set Out here' }));
    expect(shotLength.onChange.mock.lastCall[0]).toBeCloseTo(1, 6);
  });

  it('ends the shot on the frame the player was paused on, not the In frame', async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const shotLength = lengthOf();
    function Studio() {
      const [playheadSec, setPlayheadSec] = useState(null);
      return (
        <>
          <ShotPreviewPlayer take={{ name: 'Walk', src: '/data/videos/walk.mp4', video: true }} shotSec={4} startSec={1} onPlayheadChange={setPlayheadSec} />
          <ShotClipTimingBar clipSec={8} shotSec={4} startSec={1} playheadSec={playheadSec} onChangeStartSec={vi.fn()} shotLength={shotLength} />
        </>
      );
    }
    render(<Studio />);
    const video = screen.getByLabelText('Walk');
    Object.defineProperties(video, { readyState: { value: 4 }, duration: { value: 8 } });
    fireEvent.loadedMetadata(video);
    fireEvent.click(screen.getByRole('button', { name: 'Play cut' }));
    video.currentTime = 3;
    await waitFor(() => expect(screen.getByText('0:03.00')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(video.currentTime).toBe(3);
    fireEvent.click(screen.getByRole('button', { name: 'Set Out here' }));
    // 1 s to 3 s, and the paused frame itself.
    expect(shotLength.onChange.mock.lastCall[0]).toBeCloseTo(2 + 1 / 24, 6);
    play.mockRestore();
    pause.mockRestore();
  });

  it('leaves out Set Out here on a reversed clip, which ends on its start frame', () => {
    bar(lengthOf(), { playheadSec: 3, reverse: true });
    expect(screen.queryByRole('button', { name: 'Set Out here' })).toBeNull();
  });

  it('offers the choice of what gives way and says why it cannot', () => {
    const shotLength = lengthOf();
    const { unmount } = bar(shotLength);
    fireEvent.click(screen.getByRole('button', { name: 'Keep film length' }));
    expect(shotLength.onScope).toHaveBeenCalledWith('next');
    unmount();
    const last = bar(lengthOf({ nextId: null, keepBlocked: 'This is the last shot.' }));
    expect(screen.getByRole('button', { name: 'Keep film length' })).toBeDisabled();
    last.unmount();
    bar(lengthOf({ blocked: 'Needs a note.' }));
    expect(screen.getByLabelText('Shot length', { selector: 'input' })).toBeDisabled();
    expect(screen.getByText('Needs a note.')).toBeVisible();
    expect(screen.queryByTestId('clip-window-end')).toBeNull();
  });

  it('leaves the length alone on a page that does not own it', () => {
    bar(null);
    expect(screen.queryByLabelText('Shot length')).toBeNull();
    expect(screen.queryByTestId('clip-window-end')).toBeNull();
  });
});

import { describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '../../lib/downloadBlob.js';
import * as filmChecklistModule from '../../lib/filmChecklist.js';
import * as filmShotLabelModule from './filmShotLabel.js';
import { approveFilmTake, filmScript, filmSrt } from '../../lib/filmScript.js';
import { shotPosters } from './filmTakes.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { FilmShotsPanel } from './FilmShotsPanel.jsx';

const scene = (sceneId, startSec) => ({
  sceneId, startSec, endSec: startSec + 4, estimated: false, direction: '', heading: sceneId,
  action: '', narration: [], dialogue: [], notes: [], takes: [{ src: `/data/images/${sceneId}.png` }],
});

vi.mock('../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../media/HouseRulesLine.jsx', () => ({ default: () => null }));
vi.mock('../meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => <i data-testid="practice-offer" /> }));

function renderRail(posters, extra = {}) {
  const scenes = extra.scenes ?? [scene('door', 0), scene('table', 4)];
  const props = {
    plan: { sections: [], duration: 8, issues: [] }, scenes, shot: scenes[0], position: { t: 0 },
    select: vi.fn(), lines: [], recording: null, setRecording: vi.fn(), preview: null, read: false,
    blockedShots: new Set(), posters, takes: {}, onEdit: vi.fn(), onOpenEditor: vi.fn(), ...extra,
  };
  return render(<FilmShotsPanel {...props} />);
}

describe('FilmShotsPanel rail', () => {
  it('refreshes the same row to the selected in-cut clip without rejecting its source still', () => {
    const body = ['EXT. ENTRY', '[[SHOT door 4s]]', '[[TAKE source.png]]',
      '[[TAKE selected.mp4 | Video Gen clip]]', 'Enter.'].join('\n');
    const previous = filmScript(body).scenes[0];
    const approved = approveFilmTake(body, previous, previous.takes[1]);
    const current = filmScript(approved).scenes[0];
    const props = { plan: { sections: [], duration: 4 }, position: { t: 0 }, select: vi.fn(),
      lines: [], blockedShots: new Set(), onEdit: vi.fn(), onOpenEditor: vi.fn() };
    const rail = (shot) => <FilmShotsPanel {...props} scenes={[shot]} shot={shot}
      posters={shotPosters([shot], shot, shot.takes[0], shot.takes[0].src)} />;
    const { rerender } = render(rail(previous));
    const row = screen.getAllByRole('listitem')[0];
    expect(row.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/source.webp');
    fireEvent.error(row.querySelector('img'));
    fireEvent.error(row.querySelector('img'));
    expect(row.querySelector('img')).toBeNull();
    rerender(rail(current));
    expect(row.querySelector('img')).toHaveAttribute('src', '/data/video-poster-thumbnails/selected.webp');
    fireEvent.error(row.querySelector('img'));
    expect(row.querySelector('img')).toHaveAttribute('src', '/data/video-thumbnails/selected.jpg');
    rerender(rail(previous));
    expect(row.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/source.webp');
  });

  it('loads the 512px WebP derivative for a shot still and falls back to the original on error', () => {
    const posters = new Map([['door', '/data/images/door.png']]);
    renderRail(posters);
    const rail = screen.getAllByRole('listitem')[0].querySelector('img');
    expect(rail.getAttribute('src')).toBe('/data/image-thumbnails/door.webp');
    fireEvent.error(rail);
    expect(rail.getAttribute('src')).toBe('/data/images/door.png');
  });
});

describe('FilmShotsPanel missing picture', () => {
  it('falls back from an unavailable shot-start frame to the clip poster', () => {
    const timed = '/data/video-poster-thumbnails/c1.at-15.webp';
    renderRail(new Map([['door', timed]]));
    const image = screen.getAllByRole('listitem')[0].querySelector('img');
    expect(image).toHaveAttribute('src', timed);
    fireEvent.error(image);
    expect(image).toHaveAttribute('src', '/data/video-thumbnails/c1.jpg');
  });

  it('shows the empty box when a clip poster file does not load', () => {
    renderRail(new Map([['door', '/data/video-thumbnails/c1.jpg']]));
    const row = screen.getAllByRole('listitem')[0];
    fireEvent.error(row.querySelector('img')); // the WebP derivative, which falls back to the file
    fireEvent.error(row.querySelector('img'));
    expect(row.querySelector('img')).toBeNull();
    expect(row).not.toHaveTextContent('Syncing');
  });
});

describe('FilmShotsPanel clip failures', () => {
  it('shows a Clip failed chip with the error on a shot whose clip failed', () => {
    const failed = new Map([['table', { status: 'failed', shotId: 'table', error: 'provider said no' }]]);
    renderRail(new Map(), { clips: { workId: 'wr-1', revision: null, stableIds: new Set(), blocked: 'Save first.', rendering: new Set(), failed, onQueued: vi.fn() } });
    expect(screen.getByText('Clip failed')).toHaveAttribute('title', 'provider said no');
  });
});

describe('FilmShotsPanel practice link', () => {
  const batch = (rendering) => ({ workId: 'wr-1', revision: null, stableIds: new Set(), blocked: 'Save first.', rendering, failed: new Map(), onQueued: vi.fn() });

  it('offers one link however many batches are rendering, outside the live status, and none while idle', () => {
    const { unmount } = renderRail(new Map(), { rendering: new Set(['door']), stills: batch(), clips: batch(new Set(['table'])) });
    expect(screen.getByTestId('practice-offer').closest('[role="status"]')).toBeNull();
    unmount();
    renderRail(new Map(), { rendering: new Set(), stills: batch(), clips: batch(new Set()) });
    expect(screen.queryByTestId('practice-offer')).toBeNull();
  });
});

describe('FilmShotsPanel subtitles', () => {
  it('downloads the stored cues, and names why it cannot when the track is missing or out of date', () => {
    const text = filmSrt([{ shotId: 'door', speaker: 'ME', text: 'Hello.', startSec: 0, durationSec: 1.5 }]);
    renderRail(new Map(), { subtitles: { text, blocked: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Subtitles (.srt)' }));
    expect(downloadBlob).toHaveBeenCalledWith('1\n00:00:00,000 --> 00:00:01,500\nHello.\n', 'Subtitles.srt', 'application/x-subrip');
  });

  it('disables the download with a reason', () => {
    renderRail(new Map(), { subtitles: { text: '', blocked: 'Voice lines are out of date. Render them again.' } });
    const button = screen.getByRole('button', { name: 'Subtitles (.srt)' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Voice lines are out of date. Render them again.');
  });
});

describe('FilmShotsPanel Add shot', () => {
  it('asks to add a shot after the open one, beside Edit shot', () => {
    const onAdd = vi.fn();
    renderRail(new Map(), { onAdd });
    fireEvent.click(screen.getByRole('button', { name: 'Add shot' }));
    expect(onAdd).toHaveBeenCalledWith('door');
  });

  it('omits Add shot while the script cannot be edited', () => {
    renderRail(new Map());
    expect(screen.getByRole('button', { name: 'Edit shot' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add shot' })).toBeNull();
  });
});

it('steps from the rehearsal rail only when its keys are enabled', () => {
  const select = vi.fn();
  renderRail(new Map(), { select, keys: true });
  fireEvent.keyDown(screen.getByLabelText('Filter shots'), { key: 'ArrowRight' });
  expect(select).not.toHaveBeenCalled();
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  expect(select).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sceneId: 'table' }));
});

it('leaves arrows to the open review or script editor when its keys are disabled', () => {
  const select = vi.fn();
  renderRail(new Map(), { select, keys: false });
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  expect(select).not.toHaveBeenCalled();
});

describe('FilmShotsPanel checklist (#25001)', () => {
  const noPicture = (sceneId, startSec) => ({ ...scene(sceneId, startSec), takes: [] });

  it('collapses to a count, names the open shots when expanded and opens one on click', () => {
    const scenes = [scene('door', 0), noPicture('table', 4), noPicture('hall', 8)];
    const select = vi.fn();
    const onOpenPanel = vi.fn();
    render(<FilmShotsPanel plan={{ sections: [], duration: 12, issues: [] }} scenes={scenes} shot={scenes[0]} position={{ t: 0 }}
      select={select} lines="" recording={null} setRecording={vi.fn()} preview={null} read={false} blockedShots={new Set()}
      posters={new Map()} onEdit={vi.fn()} onOpenEditor={vi.fn()}
      checklist={{ voiceStatus: 'stale', cuts: [], shortfalls: new Map(), revision: null, onOpenPanel }} />);
    const toggle = screen.getByRole('button', { name: '2 to do' });
    fireEvent.click(toggle);
    const shots = screen.getByRole('list', { name: 'Every shot has a picture shots' });
    expect(shots.textContent).toContain('No picture');
    fireEvent.click(screen.getByRole('button', { name: 'Open Soundtrack' }));
    expect(onOpenPanel).toHaveBeenCalledWith('soundtrack');
    fireEvent.click(screen.getAllByRole('button', { name: /^Shot/ })[0]);
    expect(select).toHaveBeenCalledWith(scenes[1]);
  });

  it('says Ready for a cut when nothing is open', () => {
    const scenes = [scene('door', 0)];
    render(<FilmShotsPanel plan={{ sections: [], duration: 4, issues: [] }} scenes={scenes} shot={scenes[0]} position={{ t: 0 }}
      select={vi.fn()} lines="" recording={null} setRecording={vi.fn()} preview={null} read={false} blockedShots={new Set()}
      posters={new Map()} onEdit={vi.fn()} onOpenEditor={vi.fn()} checklist={{ voiceStatus: 'current' }} />);
    expect(screen.getByText('Ready for a cut')).toBeTruthy();
  });
});

it('filters the shot list by active effects and opens the matching shot including its saved settings', () => {
  const onOpenEffects = vi.fn();
  const first = { ...scene('door', 0), number: 1, transitionIn: 'vhs-tear' };
  const muted = { ...scene('table', 4), number: 2, glitches: [{ style: 'camera-flash', atSec: 1, strength: 0 }] };
  const last = { ...scene('lamp', 8), number: 3, glitches: [{ style: 'gate-jump', atSec: 1 }] };
  renderRail(new Map(), { scenes: [first, muted, last], onOpenEffects });
  expect(screen.getByRole('option', { name: 'With active effects (2)' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Filter shots'), { target: { value: 'effects' } });
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Edit effects for shot 2' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Edit effects for shot 3' }));
  expect(onOpenEffects).toHaveBeenCalledExactlyOnceWith(last);
});

describe('FilmShotsPanel notes (#24996)', () => {
  it('counts notes on the row and filters to shots with notes', () => {
    const noted = { ...scene('door', 0), notes: [{ text: 'redo the hands', start: 0, end: 10 }, { text: 'softer', start: 12, end: 20 }] };
    renderRail(new Map(), { scenes: [noted, scene('table', 4)] });
    expect(screen.getByText('2 notes')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter shots'), { target: { value: 'notes' } });
    expect(screen.getByRole('option', { name: 'With notes (1)' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('list', { name: 'Shot list' })).toHaveTextContent('door');
  });
});

describe('FilmShotsPanel Render shots fold (#25818)', () => {
  const batch = { workId: 'wr-1', revision: null, stableIds: new Set(), blocked: 'Save first.', rendering: new Set(), failed: new Map(), onQueued: vi.fn() };
  const scenes = [scene('door', 0), scene('table', 4)];
  const panel = (extra) => <FilmShotsPanel plan={{ sections: [], duration: 8, issues: [] }} scenes={scenes} shot={scenes[0]} position={{ t: 0 }}
    select={() => {}} blockedShots={new Set()} posters={new Map()} clips={batch} stills={batch} {...extra} />;
  const fold = () => screen.getByText('Render shots', { selector: 'summary' }).closest('details');

  it('stays closed while idle, opens for a render, stays closed once the user closes it and reopens for a failure', () => {
    const { rerender } = render(panel());
    expect(fold()).not.toHaveAttribute('open');
    rerender(panel({ rendering: new Set(['door']) }));
    expect(fold()).toHaveAttribute('open');
    expect(screen.getByText('1 rendering', { selector: 'summary span' })).toBeInTheDocument();
    act(() => { fold().open = false; fireEvent(fold(), new Event('toggle')); });
    rerender(panel({ rendering: new Set(['door', 'table']) }));
    expect(fold()).not.toHaveAttribute('open');
    const failed = new Map([['table', { status: 'failed', shotId: 'table', error: 'provider said no' }]]);
    rerender(panel({ rendering: new Set(['door']), clips: { ...batch, failed } }));
    expect(fold()).toHaveAttribute('open');
    expect(screen.getByText('1 rendering, 1 failed', { selector: 'summary span' })).toBeInTheDocument();
  });

  it('opens and says so when the render queue cannot be read', () => {
    render(panel({ stills: { ...batch, loadError: 'offline' } }));
    expect(fold()).toHaveAttribute('open');
    expect(screen.getByText('queue unavailable', { selector: 'summary span' })).toBeInTheDocument();
  });
});

describe('FilmShotsPanel narrow panel', () => {
  it('moves Scene Study into the overflow menu below 17rem', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 250, height: 0, top: 0, left: 0, right: 250, bottom: 0 });
    const onStudy = vi.fn();
    renderRail(new Map(), { onStudy });
    expect(screen.queryByRole('button', { name: 'Scene Study' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More shot actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Scene Study' }));
    expect(onStudy).toHaveBeenCalledTimes(1);
    rect.mockRestore();
  });
});

describe('FilmShotsPanel playback memoization', () => {
  it('skips re-rendering and filmChecklist scans across whole-second ticks within the same shot while preserving ShotStepper thresholds', () => {
    const longScenes = [
      { ...scene('door', 0), endSec: 10 },
      { ...scene('table', 10), endSec: 20 },
    ];
    const plan = { sections: [], duration: 20, issues: [] };
    const blockedShots = new Set();
    const posters = new Map();
    const select = vi.fn();
    const setRecording = vi.fn();
    const onEdit = vi.fn();
    const onOpenEditor = vi.fn();
    const cuts = [];
    const shortfalls = new Map();
    const onOpenPanel = vi.fn();
    const checklist = { voiceStatus: 'current', cuts, shortfalls, revision: null, onOpenPanel };
    const checklistSpy = vi.spyOn(filmChecklistModule, 'filmChecklist');
    const rowRenderSpy = vi.spyOn(filmShotLabelModule, 'filmShotLabel');
    const baseProps = {
      plan, scenes: longScenes, shot: longScenes[1], select, keys: false, lines: '',
      recording: null, setRecording, preview: null, read: false, blockedShots, posters,
      onEdit, onOpenEditor, checklist,
    };
    try {
      // At t=10.2 (within 1s of shot 2's 10s start), Back jumps to previous shot (door at 0s).
      const { rerender } = render(<FilmShotsPanel {...baseProps} position={{ t: 10.2 }} />);
      expect(checklistSpy).toHaveBeenCalledTimes(1);
      expect(rowRenderSpy).toHaveBeenCalledTimes(longScenes.length);
      fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
      expect(select).toHaveBeenLastCalledWith(longScenes[0]);

      // Crossing the 1s restart threshold updates ShotStepper so Back restarts shot 2, without re-running filmChecklist.
      rowRenderSpy.mockClear();
      rerender(<FilmShotsPanel {...baseProps} position={{ t: 11.5 }} />);
      expect(rowRenderSpy).toHaveBeenCalledTimes(longScenes.length);
      expect(checklistSpy).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Previous shot' }));
      expect(select).toHaveBeenLastCalledWith(longScenes[1]);

      // Subsequent whole-second ticks within the same shot skip FilmShotsPanel re-render completely.
      rowRenderSpy.mockClear();
      checklistSpy.mockClear();
      for (const t of [12.5, 13.5, 14.5, 15.5, 16.5]) {
        rerender(<FilmShotsPanel {...baseProps} position={{ t }} />);
      }
      expect(rowRenderSpy).not.toHaveBeenCalled();
      expect(checklistSpy).not.toHaveBeenCalled();

      // Even if a parent passes a fresh checklist wrapper with identical field values and forces a re-render,
      // checklistItems stays memoized on primitive/stable fields.
      rerender(
        <FilmShotsPanel {...baseProps} position={{ t: 16.5 }} keys checklist={{ voiceStatus: 'current', cuts, shortfalls, revision: null, onOpenPanel }} />,
      );
      expect(rowRenderSpy).toHaveBeenCalledTimes(longScenes.length);
      expect(checklistSpy).not.toHaveBeenCalled();
    } finally {
      checklistSpy.mockRestore();
      rowRenderSpy.mockRestore();
    }
  });
});

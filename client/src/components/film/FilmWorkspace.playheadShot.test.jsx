// #28728, #28734: after a scrub, Soundtrack cues and the Script editor use the shot at the playhead, not the shot picked last.
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';
import { filmScript } from '../../lib/filmScript.js';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map(), durations: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 4s]]\nTwo.\n\n[[SHOT c 4s]]\nThree.';
const soundtrack = {
  available: true, tracks: [], voices: {}, canAddCue: true, busy: false, uploading: false, rendering: false,
  libraryEpoch: 0, clearOverrun: vi.fn(), upload: vi.fn(),
};

function Harness() {
  const [shotId, setShotId] = useState(null);
  const [layout, setLayout] = useState(() => createDockSplit('root', 'row', [
    createDockPane('left', ['timeline', 'soundtrack'], 'timeline'), createDockPane('right', ['stage', 'script'], 'stage'),
  ], [0.5, 0.5]));
  return (
    <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={shotId} reading={false}
      onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={(id) => setShotId(id)} takes={{}} setTakes={vi.fn()}
      dockLayout={layout} onDockLayoutChange={setLayout}
      soundtrack={soundtrack} />
  );
}

describe('Film cues and Script at the playhead (#28728)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('counts the Inspector tabs for the shot at the playhead (#28734)', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    render(
      <MemoryRouter>
        <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
          onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} takes={{}} setTakes={vi.fn()}
          dockLayout={createDockSplit('root', 'row', [
            createDockPane('left', ['timeline'], 'timeline'), createDockPane('right', ['inspector'], 'inspector'),
          ], [0.5, 0.5])} onDockLayoutChange={vi.fn()} soundtrack={soundtrack}
          finishing={{ shots: { b: { textEffect: { text: 'Harbor' }, cutEffect: { style: 'dissolve', overlapSec: 1 } } } }} />
      </MemoryRouter>,
    );
    const tabName = (title) => screen.getByRole('tab', { name: new RegExp(`^${title}`) }).textContent;
    expect([tabName('Text'), tabName('Effects')]).toEqual(['Text', 'Effects']);
    act(() => timeline.props.onPreview(5, false));
    expect([tabName('Text'), tabName('Effects')]).toEqual(['TextOn', 'Effects1']);
  });

  it('follows a scrub away from the picked shot, and the script opens there', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1200);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    render(<MemoryRouter><Harness /></MemoryRouter>);
    const tab = (name) => fireEvent.click(screen.getByRole('tab', { name: new RegExp(`^${name}`) }));
    const scrub = (sec) => {
      tab('Timeline');
      act(() => timeline.props.onPreview(sec, false));
    };
    tab('Timeline');
    act(() => timeline.props.onNavigateShot(filmScript(body).scenes[0]));
    scrub(5);

    tab('Soundtrack');
    const upload = screen.getByLabelText('Upload cue audio at shot b');
    const file = new File(['x'], 'hit.wav', { type: 'audio/wav' });
    fireEvent.change(upload, { target: { files: [file] } });
    expect(soundtrack.upload).toHaveBeenCalledWith('score', file, { anchorShotId: 'b' });

    tab('Script');
    expect(screen.getByLabelText('Jump')).toHaveValue('b');
    // Playing on leaves the open script where it was, in the full text with its caret.
    fireEvent.click(screen.getByRole('button', { name: 'Edit full text' }));
    const text = screen.getByLabelText('Full screenplay');
    const caret = text.selectionStart;
    scrub(9);
    tab('Script');
    expect(screen.getByLabelText('Full screenplay')).toBe(text);
    expect(text.selectionStart).toBe(caret);
    expect(caret).toBe(body.indexOf('[[SHOT b'));
  });
});

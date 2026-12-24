import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { NumberField, FadeFields, RemoveButton, SegmentLookChip, VideoTimelineInspector } from './VideoTimelineInspector';

vi.mock('../continuity/ContinuityReportBadge.jsx', () => ({ default: () => null }));

describe('NumberField — bounds are declared once and enforced on commit', () => {
  const renderField = (props = {}) => {
    const onCommit = vi.fn();
    render(<NumberField id="f" label="Hold (s)" value={3} min={0.05} max={600} onCommit={onCommit} {...props} />);
    return { onCommit, input: screen.getByRole('spinbutton', { name: 'Hold (s)' }) };
  };

  it('puts the same bounds on the input that it clamps with', () => {
    const { input } = renderField();
    expect(input).toHaveAttribute('min', '0.05');
    expect(input).toHaveAttribute('max', '600');
  });

  it('commits on blur, not per keystroke — editing must not round-trip each stroke', () => {
    const { onCommit, input } = renderField();
    fireEvent.change(input, { target: { value: '12' } });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith(12);
  });

  it('clamps a committed value into range rather than sending it to a 400', () => {
    const { onCommit, input } = renderField();
    fireEvent.change(input, { target: { value: '9999' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith(600);
  });

  it('clamps below the minimum too', () => {
    const { onCommit, input } = renderField();
    fireEvent.change(input, { target: { value: '-5' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledWith(0.05);
  });

  it('treats an emptied field as a discard, not a commit of the minimum', () => {
    // A number input yields '' for anything unparseable, so this covers the
    // non-numeric case too. Committing here would silently write 0.05.
    const { onCommit, input } = renderField();
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
    expect(input).toHaveValue(3);
  });

  it('does not fire a save when the field is focused and blurred untouched', () => {
    const { onCommit, input } = renderField();
    fireEvent.blur(input);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('describes the field with its hint without folding it into the label', () => {
    const hint = "Clamped to the file's real length at render";
    const { input } = renderField({ hint });
    // getByLabelText resolving means the hint did not become part of the name.
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-describedby', 'f-hint');
  });
});

describe('FadeFields — bounded by the entry AND by the server cap', () => {
  const renderFades = (duration) => {
    const onCommit = vi.fn();
    render(<FadeFields idPrefix="seg" entry={{ fadeInSec: 0, fadeOutSec: 0 }} duration={duration} onCommit={onCommit} />);
    return { onCommit, fadeIn: screen.getByRole('spinbutton', { name: 'Fade in (s)' }) };
  };

  it('bounds a short entry by its own duration', () => {
    expect(renderFades(4).fadeIn).toHaveAttribute('max', '4');
  });

  it('bounds a long entry by the server 30s fade cap, not its duration', () => {
    // A 120s still would otherwise accept a 90s fade that the save 400s,
    // leaving the project unsavable until the user guessed the real limit.
    const { onCommit, fadeIn } = renderFades(120);
    expect(fadeIn).toHaveAttribute('max', '30');
    fireEvent.change(fadeIn, { target: { value: '90' } });
    fireEvent.blur(fadeIn);
    expect(onCommit).toHaveBeenCalledWith({ fadeInSec: 30 });
  });

  it('collapses to zero for a zero-length entry rather than going negative', () => {
    expect(renderFades(0).fadeIn).toHaveAttribute('max', '0');
  });
});

describe('RemoveButton', () => {
  it('is a labelled button that calls its handler', () => {
    const onClick = vi.fn();
    render(<RemoveButton label="Remove overlay" onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: /Remove overlay/ }));
    expect(onClick).toHaveBeenCalledOnce();
  });
});

describe('SegmentLookChip', () => {
  it('names the look and clears it', () => {
    const onClear = vi.fn();
    render(<SegmentLookChip look={{ preset: 'polaroid' }} onClear={onClear} />);
    expect(screen.getByText(/^Look: /)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /clear/i }));
    expect(onClear).toHaveBeenCalled();
  });
  it('renders nothing without a look', () => {
    const { container } = render(<SegmentLookChip look={null} onClear={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('retime readout', () => {
  const clip = { _key: 'c', type: 'clip', clipId: 'c1', inSec: 0, outSec: 6, speedFps: 24, reverse: true };

  it('shows speed and reverse read-only, and the retimed trim length', () => {
    render(<VideoTimelineInspector selected={clip} lane="segment" position={{ index: 0, count: 1 }} metaFor={() => null} isSegmentMissing={() => false} patchLane={vi.fn()} removeFromLane={vi.fn()} />);
    expect(screen.getByTestId('segment-retime')).toHaveTextContent('speed: 48 fps (2×) · reversed, preview is silent · set in Film');
    expect(screen.getByText(/trimmed: 3\.00s/)).toBeInTheDocument();
  });
});

describe('In and Out refuse a trim past the other end, and say why', () => {
  // An 8s, 24fps source with the clip trimmed to 6.00s..8.00s.
  const meta = { fps: 24, durationSec: 8 };
  const clipAt = (inSec, outSec) => ({ _key: 'c', type: 'clip', clipId: 'c1', inSec, outSec, speedFps: 0, reverse: false });

  // patchLane applies the edit to a held clip so the field re-renders from the
  // persisted value, as it does in the app.
  const Harness = ({ initial, onPatch }) => {
    const [clip, setClip] = useState(initial);
    const patchLane = (_lane, _key, patch, what) => {
      onPatch(what);
      setClip((c) => ({ ...c, ...patch(c) }));
    };
    return (
      <VideoTimelineInspector
        selected={clip} lane="segment" position={{ index: 0, count: 1 }} metaFor={() => meta}
        isSegmentMissing={() => false} patchLane={patchLane} removeFromLane={vi.fn()}
      />
    );
  };

  const setup = (initial = clipAt(6, 8)) => {
    const onPatch = vi.fn();
    const user = userEvent.setup();
    render(<Harness initial={initial} onPatch={onPatch} />);
    return { user, onPatch, out: screen.getByRole('spinbutton', { name: 'Out (s)' }), in: screen.getByRole('spinbutton', { name: 'In (s)' }) };
  };

  it('keeps the clip, shows the reason beside the field, and keeps the typed value', async () => {
    const { user, onPatch, out } = setup();
    await user.clear(out);
    await user.type(out, '2');
    await user.tab();
    expect(onPatch).not.toHaveBeenCalled();
    expect(out).toHaveValue(2);
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    expect(out).toHaveAttribute('aria-invalid', 'true');
    expect(out).toHaveAccessibleDescription('Out must be after In, 6.00');
  });

  it('refuses an Out equal to In and an Out closer than one frame', async () => {
    const { user, onPatch, out } = setup();
    await user.clear(out);
    await user.type(out, '6');
    await user.tab();
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    await user.clear(out);
    await user.type(out, '6.02');
    await user.tab();
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('refuses an In at or after Out', async () => {
    const { user, onPatch, in: inField } = setup();
    await user.clear(inField);
    await user.type(inField, '7.99');
    await user.tab();
    expect(screen.getByText('In must be before Out, 8.00')).toBeInTheDocument();
    expect(inField).toHaveAttribute('aria-invalid', 'true');
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('keeps focus on the field after a refused Enter so the value can be corrected', async () => {
    const { user, onPatch, out } = setup();
    await user.clear(out);
    await user.type(out, '2{Enter}');
    expect(out).toHaveFocus();
    expect(out).toHaveValue(2);
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('reverts a refused value and clears the reason on Escape', async () => {
    const { user, onPatch, out } = setup();
    await user.clear(out);
    await user.type(out, '2{Enter}');
    await user.keyboard('{Escape}');
    expect(out).toHaveValue(8);
    expect(out).toHaveFocus();
    expect(screen.queryByText(/Out must be after In/)).not.toBeInTheDocument();
    expect(out).not.toHaveAttribute('aria-invalid');
    await user.tab();
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('clears the reason once the value is corrected, and commits the corrected value', async () => {
    const { user, onPatch, out } = setup();
    await user.clear(out);
    await user.type(out, '2{Enter}');
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    await user.clear(out);
    await user.type(out, '7');
    expect(screen.queryByText(/Out must be after In/)).not.toBeInTheDocument();
    await user.tab();
    expect(onPatch).toHaveBeenCalledWith('trim');
    expect(out).toHaveValue(7);
  });

  it('lets a value past the source length clamp as before', async () => {
    const { user, out } = setup();
    await user.clear(out);
    await user.type(out, '99');
    await user.tab();
    expect(screen.queryByText(/Out must be after In/)).not.toBeInTheDocument();
    expect(out).toHaveValue(8);
  });

  it.each([
    ['Out', '-5', 'Out must be after In, 6.00'],
    ['In', '99', 'In must be before Out, 8.00'],
  ])('refuses an %s of %s, which the field limits would turn into a one-frame clip', async (field, typed, reason) => {
    const { user, onPatch } = setup();
    const input = screen.getByRole('spinbutton', { name: `${field} (s)` });
    await user.clear(input);
    await user.type(input, typed);
    await user.tab();
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(onPatch).not.toHaveBeenCalled();
  });

  it('waits for the commit before it gives a reason, so a longer number can be typed', async () => {
    const { user, out } = setup();
    await user.clear(out);
    await user.type(out, '2');
    expect(screen.queryByText(/Out must be after In/)).not.toBeInTheDocument();
    await user.tab();
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
  });

  // The field stays mounted here, as it does in the editor.
  it.each([
    ['the selected clip changes', { ...clipAt(6, 8), _key: 'd' }],
    ['undo changes the clip', clipAt(5, 8)],
  ])('drops a refused value and its reason when %s', async (_when, next) => {
    const user = userEvent.setup();
    const inspector = (selected) => (
      <VideoTimelineInspector
        selected={selected} lane="segment" position={{ index: 0, count: 1 }} metaFor={() => meta}
        isSegmentMissing={() => false} patchLane={vi.fn()} removeFromLane={vi.fn()}
      />
    );
    const { rerender } = render(inspector(clipAt(6, 8)));
    const out = screen.getByRole('spinbutton', { name: 'Out (s)' });
    await user.clear(out);
    await user.type(out, '2{Enter}');
    expect(screen.getByText('Out must be after In, 6.00')).toBeInTheDocument();
    rerender(inspector(next));
    expect(screen.queryByText(/Out must be after In/)).not.toBeInTheDocument();
    expect(screen.getByRole('spinbutton', { name: 'Out (s)' })).toBe(out);
    expect(out).toHaveValue(8);
  });
});

it.each([['overlay', 'overlay-start'], ['audio', 'bed-start']])('starts the selected %s at the playhead', (lane, id) => {
  const entry = { _key: 'e1', assetKind: 'images', assetFile: 'logo.png', startSec: 2, durationSec: 3 };
  const patchLane = vi.fn();
  render(<VideoTimelineInspector selected={entry} lane={lane} position={{ index: -1, count: 1 }} metaFor={() => null} imageFor={() => null} bedName={() => 'Song'} isSegmentMissing={() => false} playheadRef={{ current: 83.45 }} patchLane={patchLane} removeFromLane={vi.fn()} updateLanes={vi.fn()} />);
  expect(document.getElementById(id)).toHaveValue(2);
  fireEvent.click(screen.getByRole('button', { name: 'Start at playhead' }));
  expect(patchLane).toHaveBeenCalledExactlyOnceWith(lane, 'e1', expect.any(Function), 'start change');
  expect(patchLane.mock.calls[0][2](entry)).toEqual({ startSec: 83.45 });
});

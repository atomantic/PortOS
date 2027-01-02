import { expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { updateBodySchema } from '../../../../server/lib/video/videoTimelineValidation.js';
import GlitchPreview from '../videoEditor/GlitchPreview.jsx';
import VideoTimelineClipEffects from './VideoTimelineClipEffects.jsx';

vi.mock('../../services/apiSystem.js', () => ({ getSettings: async () => ({}), updateSettings: vi.fn() }));

const clip = (extra) => ({ type: 'clip', clipId: 'take', inSec: 0, outSec: 4, ...extra });
const whole = { x: 0, y: -25, width: 100, height: 50 };

// Every control of the panel for a clip between two others, used in turn on the same saved segment. What each one saves.
function everyEdit(segment) {
  const edits = [];
  const lane = [clip(), segment, clip()].map((entry, i) => ({ ...entry, _key: `k${i}` }));
  const { container, unmount } = render(
    <VideoTimelineClipEffects segment={lane[1]} index={1} segments={lane} metaFor={() => null} playheadRef={{ current: 0 }} playersRef={{ current: {} }}
      patchLane={(_lane, _key, patch) => edits.push(patch(lane[1]))} />,
    { wrapper: GlitchPreview },
  );
  const use = (control, value) => {
    fireEvent.change(control, { target: { value } });
    fireEvent.pointerUp(control);
    fireEvent.blur(control);
  };
  for (const control of container.querySelectorAll('select, input, button:not([aria-expanded])')) {
    if (control.tagName === 'SELECT') for (const { value } of [...control.options]) use(control, value);
    else if (control.tagName === 'BUTTON' || control.type === 'checkbox') fireEvent.click(control);
    else for (const value of { range: [control.min, control.max], number: ['120', '0.5'], color: ['#123456'], text: ['Later'] }[control.type]) use(control, value);
  }
  unmount();
  return edits;
}

it('saves only what the server keeps, from every control', () => {
  const written = new Set();
  const segments = [
    clip(),
    clip({
      transitionIn: 'vhs-tear', transitionInPlacement: whole, wipeOut: { style: 'iris', color: '#ff0000' }, cutEffect: { style: 'beat-toggle', enabled: true, overlapSec: 1, rate: 'beat' },
      glitches: [{ atSec: 0.5, style: 'light-leak', count: 2, everySec: 1 }, { atSec: 1, style: 'vhs-rewind', rewindFootage: true }, { atSec: 1, style: 'signal-tune' }],
      textEffect: { text: 'Chapter One', entrance: 'fade', exit: 'fade' },
    }),
    clip({ wipeIn: { style: 'horizontal-slit' }, transitionOut: 'color-block', transitionOutPlacement: whole, glitches: [{ atSec: 0, style: 'signal-tune', wholeShot: true }] }),
  ];
  for (const segment of segments) {
    for (const edit of everyEdit(segment)) {
      for (const key of Object.keys(edit)) written.add(key);
      // As the request carries it: a field set to undefined is not there.
      const sent = JSON.parse(JSON.stringify({ ...segment, ...edit }));
      expect(updateBodySchema.parse({ segments: [sent] }).segments[0]).toEqual(sent);
    }
  }
  expect([...written].sort()).toEqual([
    'cutEffect', 'filmLook', 'glitches', 'textEffect', 'transitionIn', 'transitionInPlacement', 'transitionOut', 'transitionOutPlacement', 'wipeIn', 'wipeOut',
  ]);
});

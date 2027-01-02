/** Storyboard tiles ask for the 512px derivative, not the multi-MB original; sketches and staged references stay. */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { getMoodBoard } from '../../services/apiMoodBoard.js';
import MoodBoardPinPicker from './MoodBoardPinPicker';
import PanelCard from './PanelCard';
import PanelMakeTab from './PanelMakeTab';

vi.mock('../../services/apiMoodBoard.js', () => ({ getMoodBoard: vi.fn() }));

const STAGED = 'ref-00000000-0000-0000-0000-000000000000.png';
const panel = { id: 'panel-1', castIds: [], environmentIds: [], objectIds: [], action: '', takes: [], selectedTakeId: null };

const card = (take) => <PanelCard panel={{ ...panel, takes: [take], selectedTakeId: take.id }} number={1} sketchNonce={() => 0} />;

describe('storyboard small tiles', () => {
  it('shows a panel card thumbnail that falls back to the original, and leaves sketches and staged references alone', () => {
    const view = render(card({ id: 't1', image: 'art.png' }));
    const img = view.container.querySelector('img');
    expect(img).toHaveAttribute('src', '/data/image-thumbnails/art.webp');
    fireEvent.error(img);
    expect(img).toHaveAttribute('src', '/data/images/art.png');
    view.rerender(card({ id: 't2', sketchKey: 'draft' }));
    expect(view.container.querySelector('img')).toHaveAttribute('src', '/api/media/sketches/draft/png?v=0');
    view.rerender(card({ id: 't3', image: STAGED }));
    expect(view.container.querySelector('img')).toHaveAttribute('src', `/data/image-refs/${STAGED}`);
  });

  it('shows Make tab references and frames as thumbnails', () => {
    const current = {
      ...panel,
      takes: [{ id: 'take-1', image: 'frame.png' }],
      make: {
        nodes: {
          'node-refs': { extraRefs: [{ image: 'ref.png', label: 'Coat' }], excludedRefs: [] },
          'node-image': { takeIds: ['take-1'], completedJobIds: [], failedJobIds: [], jobIds: [], sentRefs: [] },
        },
      },
    };
    render(
      <MemoryRouter>
        <PanelMakeTab board={{ id: 'sb-1', artStyle: 'production-sketch' }} found={{ panel: current, beat: { id: 'beat-1', panels: [current] } }}
          sketchNonce={() => 0} handlers={{}} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('img', { name: 'Coat' })).toHaveAttribute('src', '/data/image-thumbnails/ref.webp');
    expect(screen.getByRole('button', { name: 'Frame 1' }).querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/frame.webp');
  });

  it('shows mood board pins as thumbnails', async () => {
    getMoodBoard.mockResolvedValue({ items: [{ id: 'pin-1', type: 'image', mediaKey: 'image:pin.png', caption: 'Dusk' }] });
    render(<MoodBoardPinPicker open moodBoardId="mb-1" onClose={() => {}} onSelect={() => {}} />);
    const pin = await screen.findByRole('button', { name: 'Dusk' });
    expect(within(pin).getByRole('presentation')).toHaveAttribute('src', '/data/image-thumbnails/pin.webp');
  });
});

import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DeckSampleModal from './DeckSampleModal';

const apiMocks = vi.hoisted(() => ({
  analyzeDeckSample: vi.fn(),
  addDeckSample: vi.fn(),
}));
const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('../../services/apiDecks.js', () => apiMocks);
vi.mock('../ui/Toast', () => ({ default: toastMocks }));
vi.mock('../imageGen/GalleryImagePicker', async () => {
  const { default: Modal } = await import('../ui/Modal.jsx');
  return {
    default: ({ open, onClose, onSelect }) => (
      <Modal open={open} onClose={onClose} ariaLabel="Gallery image picker">
        <button
          type="button"
          onClick={() => {
            onSelect({ filename: 'poster.png', previewUrl: 'data:image/png;base64,x' });
            onClose();
          }}
        >
          Select gallery image
        </button>
      </Modal>
    ),
  };
});
vi.mock('../universe/VisionProviderPicker', () => ({
  default: ({ onChange }) => (
    <button type="button" onClick={() => onChange({ providerId: 'ollama', model: 'qwen-vl' })}>
      Select vision model
    </button>
  ),
}));

const deck = { id: 'deck-1', name: 'Arcana' };
const analysisWithLayoutDiff = {
  sample: {
    id: 'sample-1',
    title: 'Gilded Tarot Poster',
    prompt: 'Woodblock linework with antique gold leaf.',
    image: 'poster.png',
  },
  proposed: {
    styleNotes: 'Antique gold woodblock illustration',
    layoutPrompt: 'Centered medallion with corner indices',
    influences: { embrace: ['woodblock'], avoid: ['neon'] },
  },
  diff: {
    hasChanges: true,
    styleNotes: { before: 'Minimal', after: 'Antique gold woodblock illustration', changed: true },
    layoutPrompt: { before: 'Full bleed', after: 'Centered medallion with corner indices', changed: true },
    influences: {
      embrace: { changed: true, added: ['woodblock'], removed: [] },
      avoid: { changed: true, added: ['neon'], removed: [] },
    },
  },
  rationale: 'Matches vintage tarot framing.',
};

const pickImageAndVision = () => {
  fireEvent.click(screen.getByRole('button', { name: /Upload or choose image/i }));
  fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select vision model' }));
};

describe('DeckSampleModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('analyzes a sample, renders read-only prompt and Card layout diff, and adopts style on confirmation', async () => {
    apiMocks.analyzeDeckSample.mockResolvedValue(analysisWithLayoutDiff);
    const updatedDeck = { ...deck, samples: [analysisWithLayoutDiff.sample] };
    apiMocks.addDeckSample.mockResolvedValue(updatedDeck);
    const onClose = vi.fn();
    const onSaved = vi.fn();

    render(<DeckSampleModal deck={deck} open onClose={onClose} onSaved={onSaved} />);

    expect(screen.getByRole('button', { name: /Upload or choose image/i })).toHaveClass('aspect-[2/3]');
    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze sample/i }));

    expect(await screen.findByText('Style guide preview')).toBeInTheDocument();
    expect(screen.getByText('Woodblock linework with antique gold leaf.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Card layout' })).toBeInTheDocument();
    expect(screen.getByText('Full bleed')).toBeInTheDocument();
    expect(screen.getByText('Centered medallion with corner indices')).toBeInTheDocument();

    expect(apiMocks.analyzeDeckSample).toHaveBeenCalledWith(
      'deck-1',
      { image: 'poster.png', title: undefined, providerId: 'ollama', model: 'qwen-vl' },
      { silent: true },
    );

    fireEvent.click(screen.getByRole('button', { name: /Adopt style \+ add/i }));

    await waitFor(() => expect(apiMocks.addDeckSample).toHaveBeenCalledWith(
      'deck-1',
      {
        sample: { ...analysisWithLayoutDiff.sample, title: 'Gilded Tarot Poster' },
        adopt: analysisWithLayoutDiff.proposed,
      },
      { silent: true },
    ));
    expect(toastMocks.success).toHaveBeenCalledWith('Style guide adopted from sample');
    expect(onSaved).toHaveBeenCalledWith(updatedDeck);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('adds sample without adopting style and omits Card layout when unchanged', async () => {
    const noLayoutChange = {
      ...analysisWithLayoutDiff,
      diff: {
        ...analysisWithLayoutDiff.diff,
        layoutPrompt: { before: 'Full bleed', after: 'Full bleed', changed: false },
      },
    };
    apiMocks.analyzeDeckSample.mockResolvedValue(noLayoutChange);
    apiMocks.addDeckSample.mockResolvedValue(deck);
    const onSaved = vi.fn();

    render(<DeckSampleModal deck={deck} open onClose={vi.fn()} onSaved={onSaved} />);

    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze sample/i }));

    await screen.findByText('Style guide preview');
    expect(screen.queryByRole('heading', { name: 'Card layout' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Add sample only/i }));

    await waitFor(() => expect(apiMocks.addDeckSample).toHaveBeenCalledWith(
      'deck-1',
      {
        sample: { ...noLayoutChange.sample, title: 'Gilded Tarot Poster' },
        adopt: undefined,
      },
      { silent: true },
    ));
    expect(toastMocks.success).toHaveBeenCalledWith('Sample added');
    expect(onSaved).toHaveBeenCalledWith(deck);
  });

  it('transfers keyboard focus via useSwapFocus and resets vision state on close', async () => {
    const user = userEvent.setup();
    apiMocks.analyzeDeckSample.mockResolvedValue(analysisWithLayoutDiff);

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>Open sample modal</button>
          <DeckSampleModal deck={deck} open={open} onClose={() => setOpen(false)} onSaved={vi.fn()} />
        </>
      );
    }

    render(<Harness />);
    pickImageAndVision();

    const analyzeButton = screen.getByRole('button', { name: /Analyze sample/i });
    analyzeButton.focus();
    await user.keyboard('{Enter}');

    const addOnlyButton = await screen.findByRole('button', { name: /Add sample only/i });
    expect(addOnlyButton).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open sample modal' }));

    fireEvent.click(screen.getByRole('button', { name: /Upload or choose image/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
    expect(screen.getByRole('button', { name: /Analyze sample/i })).toBeDisabled();
  });
});

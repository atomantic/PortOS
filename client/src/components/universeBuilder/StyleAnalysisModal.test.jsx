import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import StyleAnalysisModal from './StyleAnalysisModal';

vi.mock('../imageGen/GalleryImagePicker', async () => {
  const { default: Modal } = await import('../ui/Modal.jsx');
  return {
    default: ({ open, onClose, onSelect }) => (
      <Modal open={open} onClose={onClose} ariaLabel="Gallery image picker">
        <button
          type="button"
          onClick={() => {
            onSelect({ filename: 'sample.png', previewUrl: 'data:image/png;base64,x' });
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

const sampleAnalysis = {
  reference: {
    id: 'ref-1',
    title: 'Ink Wash Study',
    prompt: 'Muted ink wash with heavy grain.',
    imageRefs: ['sample.png'],
  },
  proposed: {
    styleNotes: 'Tactile ink wash',
    influences: { embrace: ['ink wash'], avoid: ['gloss'] },
  },
  diff: {
    hasChanges: true,
    styleNotes: { before: 'Clean vectors', after: 'Tactile ink wash', changed: true },
    influences: {
      embrace: { changed: true, added: ['ink wash'], removed: ['clean vectors'] },
      avoid: { changed: true, added: ['gloss'], removed: [] },
    },
  },
  rationale: 'Favors tactile marks.',
};

function ModalHarness(props) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Reopen modal</button>
      <StyleAnalysisModal
        open={open}
        onClose={() => setOpen(false)}
        ariaLabel="Analyze style modal"
        heading="Analyze style"
        subtitle="Pick an image to analyze."
        titleId="test-style-title"
        promptId="test-style-prompt"
        visionLabel="Vision model"
        analyzeLabel="Analyze image"
        addOnlyLabel="Add reference only"
        {...props}
      />
    </>
  );
}

const pickImageAndVision = () => {
  fireEvent.click(screen.getByRole('button', { name: /Upload or choose image/i }));
  fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select vision model' }));
};

describe('StyleAnalysisModal', () => {
  it('transfers keyboard focus via useSwapFocus from Analyze to the Add-only button', async () => {
    const user = userEvent.setup();
    const onAnalyze = vi.fn().mockResolvedValue(sampleAnalysis);
    render(<ModalHarness editablePrompt onAnalyze={onAnalyze} onPersist={vi.fn()} />);

    pickImageAndVision();

    const analyzeButton = screen.getByRole('button', { name: /Analyze image/i });
    analyzeButton.focus();
    await user.keyboard('{Enter}');

    const addOnlyButton = await screen.findByRole('button', { name: /Add reference only/i });
    expect(addOnlyButton).toHaveFocus();
  });

  it('resets image, title, prompt, analysis, and vision on close and after persisting', async () => {
    const onAnalyze = vi.fn().mockResolvedValue(sampleAnalysis);
    const onPersist = vi.fn().mockResolvedValue(true);
    render(<ModalHarness editablePrompt onAnalyze={onAnalyze} onPersist={onPersist} />);

    // First session: fill everything, analyze, then close via Cancel
    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze image/i }));
    await screen.findByText('Style guide preview');
    expect(screen.getByLabelText(/Title/i)).toHaveValue('Ink Wash Study');
    expect(screen.getByLabelText(/Recreation prompt/i)).toHaveValue('Muted ink wash with heavy grain.');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('heading', { name: 'Analyze style' })).not.toBeInTheDocument();

    // Reopen and verify all fields including vision were reset
    fireEvent.click(screen.getByRole('button', { name: 'Reopen modal' }));
    expect(screen.getByLabelText(/Title/i)).toHaveValue('');
    expect(screen.getByLabelText(/Recreation prompt/i)).toHaveValue('');
    expect(screen.queryByText('Style guide preview')).not.toBeInTheDocument();

    // Pick only an image without selecting a vision model: Analyze must stay disabled
    fireEvent.click(screen.getByRole('button', { name: /Upload or choose image/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
    expect(screen.getByRole('button', { name: /Analyze image/i })).toBeDisabled();

    // Select vision model, analyze, persist, then reopen and verify full reset again
    fireEvent.click(screen.getByRole('button', { name: 'Select vision model' }));
    expect(screen.getByRole('button', { name: /Analyze image/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /Analyze image/i }));
    await screen.findByText('Style guide preview');
    fireEvent.click(screen.getByRole('button', { name: /Add reference only/i }));

    await waitFor(() => expect(
      screen.queryByRole('heading', { name: 'Analyze style' }),
    ).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Reopen modal' }));
    expect(screen.getByLabelText(/Title/i)).toHaveValue('');
    expect(screen.getByLabelText(/Recreation prompt/i)).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: /Upload or choose image/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
    expect(screen.getByRole('button', { name: /Analyze image/i })).toBeDisabled();
  });

  it('guards closing and backdrop dismissal while analyzing or persisting', async () => {
    const analyzeDeferred = Promise.withResolvers();
    const persistDeferred = Promise.withResolvers();
    const onClose = vi.fn();

    render(
      <StyleAnalysisModal
        open
        onClose={onClose}
        ariaLabel="Analyze style modal"
        heading="Analyze style"
        subtitle="Pick an image to analyze."
        titleId="guard-title"
        promptId="guard-prompt"
        editablePrompt
        visionLabel="Vision model"
        analyzeLabel="Analyze image"
        addOnlyLabel="Add reference only"
        onAnalyze={() => analyzeDeferred.promise}
        onPersist={() => persistDeferred.promise}
      />,
    );

    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze image/i }));

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    const backdrop = screen.getByRole('dialog', { name: 'Analyze style modal' }).parentElement;
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    analyzeDeferred.resolve(sampleAnalysis);
    await screen.findByText('Style guide preview');

    fireEvent.click(screen.getByRole('button', { name: /Add reference only/i }));
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    persistDeferred.resolve(true);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('enforces editable prompt required and max-length validation', async () => {
    const onAnalyze = vi.fn().mockResolvedValue(sampleAnalysis);
    render(<ModalHarness editablePrompt promptMax={20} onAnalyze={onAnalyze} onPersist={vi.fn()} />);

    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze image/i }));
    await screen.findByText('Style guide preview');

    // Returned prompt is 32 chars > promptMax (20), so Add and Adopt must be disabled
    const addBtn = screen.getByRole('button', { name: /Add reference only/i });
    const adoptBtn = screen.getByRole('button', { name: /Adopt style \+ add/i });
    expect(addBtn).toBeDisabled();
    expect(adoptBtn).toBeDisabled();

    // Shortening within limit enables both buttons
    const promptInput = screen.getByLabelText(/Recreation prompt/i);
    fireEvent.change(promptInput, { target: { value: 'Short ink prompt' } });
    expect(addBtn).toBeEnabled();
    expect(adoptBtn).toBeEnabled();

    // Blank prompt disables both buttons
    fireEvent.change(promptInput, { target: { value: '   ' } });
    expect(addBtn).toBeDisabled();
    expect(adoptBtn).toBeDisabled();
  });

  it('renders read-only prompt and optional renderExtraDiff slot only after analysis', async () => {
    const onAnalyze = vi.fn().mockResolvedValue({
      sample: {
        title: 'Tarot Poster',
        prompt: 'Gold-foil art nouveau frame.',
      },
      diff: {
        hasChanges: true,
        layoutPrompt: { before: 'Plain border', after: 'Ornate gold frame', changed: true },
      },
    });
    const renderExtraDiff = vi.fn((analysis) => (
      <section>
        <h3>Extra diff</h3>
        <p>{analysis.diff.layoutPrompt.after}</p>
      </section>
    ));

    render(
      <ModalHarness
        editablePrompt={false}
        onAnalyze={onAnalyze}
        onPersist={vi.fn()}
        renderExtraDiff={renderExtraDiff}
      />,
    );

    expect(screen.queryByRole('textbox', { name: /Recreation prompt/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Recreation prompt')).not.toBeInTheDocument();
    expect(renderExtraDiff).not.toHaveBeenCalled();

    pickImageAndVision();
    fireEvent.click(screen.getByRole('button', { name: /Analyze image/i }));

    expect(await screen.findByText('Gold-foil art nouveau frame.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: /Recreation prompt/i })).not.toBeInTheDocument();
    expect(screen.getByText('Extra diff')).toBeInTheDocument();
    expect(screen.getByText('Ornate gold frame')).toBeInTheDocument();
    expect(renderExtraDiff).toHaveBeenCalledTimes(1);
  });
});

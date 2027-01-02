import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import VoiceSource from './VoiceSource.jsx';
import * as apiVoice from '../../../services/apiVoice';

vi.mock('../../../services/apiVoice', () => ({
  listVoices: vi.fn(),
  fetchPiperVoice: vi.fn(),
  listStudioVoices: vi.fn(),
  manageZonos: vi.fn(),
}));

vi.mock('../../../services/apiCatalog', () => ({
  listVoiceDesigns: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
  saveVoiceDesign: vi.fn(),
}));

const readyStatus = {
  supported: true,
  ready: true,
  busy: false,
  state: 'idle',
  zonos: { supported: true, small: true, mini: true, busy: false, state: 'idle', detail: '' },
};

function Harness({ initialDraft, busy = '', cancelImport = vi.fn(), status = readyStatus }) {
  const [draft, setDraft] = useState(initialDraft);
  const take = {
    draft,
    patch: fields => setDraft(current => ({ ...current, ...fields })),
    busy,
    error: '',
    clearError: vi.fn(),
    importTake: vi.fn(),
    cancelImport,
    mic: { supported: false, unsaved: false, opening: false, recording: false },
  };
  return (
    <MemoryRouter>
      <VoiceSource take={take} status={status} showSetup={vi.fn()} reference={null} recipe={null} />
    </MemoryRouter>
  );
}

describe('VoiceSource inline validation hints and cancel control', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiVoice.listStudioVoices.mockResolvedValue({
      items: [{ id: 'ref-1', label: 'Narrator Ref', canReference: true }],
      nextCursor: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows inline hints next to disabled Generate base for direction, rights, and seed range', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initialDraft={{
          open: true,
          engine: 'zonos-small',
          choice: '',
          text: 'Hello river.',
          instructions: '',
          direction: '',
          referenceId: '',
          rightsConfirmed: false,
          seed: 42,
        }}
      />,
    );

    const generateBtn = screen.getByRole('button', { name: /Generate base/i });
    expect(generateBtn).toBeDisabled();
    expect(screen.getAllByText(/Enter voice or acting direction, or choose a confirmed speaker reference/i).length).toBeGreaterThan(0);

    // Selecting speaker reference without confirming rights shows rights reminder
    const refSelect = await screen.findByLabelText(/Speaker reference/i);
    await screen.findByRole('option', { name: 'Narrator Ref' });
    await user.selectOptions(refSelect, 'ref-1');
    expect(screen.getAllByText(/Confirm permission to use the selected speaker reference/i).length).toBeGreaterThan(0);
    expect(generateBtn).toBeDisabled();

    // Confirming rights clears reminder and enables Generate base
    await user.click(screen.getByRole('checkbox'));
    expect(screen.queryByText(/Confirm permission to use the selected speaker reference/i)).not.toBeInTheDocument();
    expect(generateBtn).toBeEnabled();

    // Invalid seed shows range hint and disables Generate base
    const seedInput = screen.getByLabelText(/Variation seed/i);
    await user.clear(seedInput);
    expect(screen.getAllByText(/0 to 2147483647/).length).toBeGreaterThan(0);
    expect(generateBtn).toBeDisabled();
  });

  it('renders an enabled Cancel button next to the busy spinner outside any disabled fieldset', async () => {
    const user = userEvent.setup();
    const cancelImport = vi.fn();
    render(
      <Harness
        busy="Generating base voice…"
        cancelImport={cancelImport}
        initialDraft={{
          open: true,
          engine: 'zonos-small',
          choice: '',
          text: 'Hello river.',
          instructions: 'Warm alto',
          direction: '',
          referenceId: '',
          rightsConfirmed: false,
          seed: 42,
        }}
      />,
    );

    const cancelBtn = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelBtn).toBeEnabled();
    expect(cancelBtn.closest('fieldset')).toBeNull();

    await user.click(cancelBtn);
    expect(cancelImport).toHaveBeenCalledTimes(1);
  });
});

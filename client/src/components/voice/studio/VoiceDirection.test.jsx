import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import VoiceDirection, { performanceRequest, validatePerformanceRequest } from './VoiceDirection.jsx';
import * as apiVoice from '../../../services/apiVoice';
import * as apiCatalog from '../../../services/apiCatalog';

vi.mock('../../../services/apiVoice', () => ({
  listStudioVoices: vi.fn(),
}));

vi.mock('../../../services/apiCatalog', () => ({
  listVoiceDesigns: vi.fn(),
  saveVoiceDesign: vi.fn(),
}));

function Harness({ initialDraft }) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <MemoryRouter>
      <VoiceDirection draft={draft} patch={fields => setDraft(current => ({ ...current, ...fields }))} />
    </MemoryRouter>
  );
}

describe('validatePerformanceRequest and performanceRequest', () => {
  it('returns plain-language blockers for all four rule classes and null request', () => {
    const emptyZonos = validatePerformanceRequest({
      engine: 'zonos-small',
      instructions: '',
      direction: '',
      seed: 42,
      text: 'Hello',
    });
    expect(emptyZonos.request).toBeNull();
    expect(emptyZonos.fieldBlockers.direction).toMatch(/voice or acting direction/i);
    expect(emptyZonos.fieldBlockers.direction).toMatch(/speaker reference/i);
    expect(performanceRequest({ engine: 'zonos-small', instructions: '', direction: '', seed: 42, text: 'Hello' })).toBeNull();

    const missingRights = validatePerformanceRequest({
      engine: 'zonos-small',
      instructions: '',
      direction: '',
      seed: 42,
      referenceId: 'ref-1',
      rightsConfirmed: false,
      text: 'Hello',
    });
    expect(missingRights.request).toBeNull();
    expect(missingRights.fieldBlockers.rights).toMatch(/permission/i);
    expect(missingRights.fieldBlockers.direction).toBeUndefined();

    const overLimit = validatePerformanceRequest({
      engine: 'auk',
      instructions: 'a'.repeat(2001),
      direction: 'b'.repeat(2001),
      seed: 42,
      text: 'Hello',
    });
    expect(overLimit.request).toBeNull();
    expect(overLimit.fieldBlockers.instructionsLength).toMatch(/2,000/);
    expect(overLimit.fieldBlockers.directionLength).toMatch(/2,000/);

    for (const badSeed of ['', '  ', -1, 2147483648, 1.5, 'abc']) {
      const invalidSeed = validatePerformanceRequest({
        engine: 'auk',
        instructions: 'Warm alto',
        direction: '',
        seed: badSeed,
        text: 'Hello',
      });
      expect(invalidSeed.request).toBeNull();
      expect(invalidSeed.fieldBlockers.seed).toMatch(/0 to 2147483647/);
    }
  });

  it('preserves normalized performanceRequest payload when valid', () => {
    const result = validatePerformanceRequest({
      engine: 'zonos-small',
      instructions: '',
      direction: 'Quietly',
      seed: '7',
      referenceId: 'ref-1',
      rightsConfirmed: true,
      text: 'Line',
    });
    expect(result.blockers).toEqual([]);
    expect(result.request).toEqual({
      engine: 'zonos-small',
      instructions: '',
      direction: 'Quietly',
      seed: 7,
      referenceId: 'ref-1',
      rightsConfirmed: true,
      text: 'Line',
    });
    expect(performanceRequest({
      engine: 'zonos-small',
      instructions: '',
      direction: 'Quietly',
      seed: '7',
      referenceId: 'ref-1',
      rightsConfirmed: true,
      text: 'Line',
    })).toEqual(result.request);
  });
});

describe('VoiceDirection inline hints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiVoice.listStudioVoices.mockResolvedValue({
      items: [{ id: 'ref-1', label: 'Hero Voice', canReference: true }],
      nextCursor: null,
    });
    apiCatalog.listVoiceDesigns.mockResolvedValue({ items: [], nextCursor: null });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows and clears inline hints for empty direction, speaker rights confirmation, and seed range', async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initialDraft={{
          engine: 'zonos-small',
          instructions: '',
          direction: '',
          seed: 42,
          referenceId: '',
          rightsConfirmed: false,
        }}
      />,
    );

    expect(screen.getByText(/Enter voice or acting direction, or choose a confirmed speaker reference/i)).toBeInTheDocument();

    // Select speaker reference without checking rights
    const refSelect = await screen.findByLabelText(/Speaker reference/i);
    await screen.findByRole('option', { name: 'Hero Voice' });
    await user.selectOptions(refSelect, 'ref-1');
    expect(screen.getByText(/Confirm permission to use the selected speaker reference/i)).toBeInTheDocument();

    // Check rights box clears reminder
    await user.click(screen.getByRole('checkbox'));
    expect(screen.queryByText(/Confirm permission to use the selected speaker reference/i)).not.toBeInTheDocument();

    // Out-of-range / empty seed shows range hint
    const seedInput = screen.getByLabelText(/Variation seed/i);
    await user.clear(seedInput);
    expect(screen.getByText(/0 to 2147483647/)).toBeInTheDocument();
    await user.type(seedInput, '2147483648');
    expect(screen.getByText(/0 to 2147483647/)).toBeInTheDocument();
    await user.clear(seedInput);
    await user.type(seedInput, '10');
    expect(screen.queryByText(/0 to 2147483647/)).not.toBeInTheDocument();
  });
});

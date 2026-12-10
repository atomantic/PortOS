import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import { listVoiceDesigns } from '../../../services/apiVoiceDesigns';
import VoiceCanonSection from './VoiceCanonSection';

vi.mock('../../../services/apiVoiceDesigns', () => ({ listVoiceDesigns: vi.fn() }));

it('copies a selected library description into the cast draft without assigning audio or preserving approval', async () => {
  const onPatch = vi.fn();
  listVoiceDesigns.mockResolvedValue({ items: [{ id: 'v1', label: 'Lantern', description: 'Soft alto.' }] });
  render(<MemoryRouter><VoiceCanonSection entry={{ id: 'fixture', voiceId: 'piper:existing',
    voiceCanon: { approved: true, description: 'Old voice.', defaultDelivery: 'Measured.' } }} onPatch={onPatch} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Choose from voice library' }));
  expect(onPatch).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Use Lantern' }));
  expect(onPatch).toHaveBeenCalledWith({ voiceCanon: {
    version: 1, approved: false, description: 'Soft alto.', defaultDelivery: 'Measured.', sourcePolicy: 'designed',
  } });
});

import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import CatalogVoices from './CatalogVoices';
import * as api from '../services/apiVoiceDesigns';

vi.mock('../services/apiVoiceDesigns', () => ({
  draftVoiceDesign: vi.fn(), getVoiceDesign: vi.fn(), listVoiceDesigns: vi.fn(), saveVoiceDesign: vi.fn(), deleteVoiceDesign: vi.fn(),
}));
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../components/musicVideo/MusicVideoLlmPicker', () => ({
  default: ({ onChange }) => <button type="button" onClick={() => onChange({ providerId: 'fixture', model: 'test', effort: '' })}>Select test preset</button>,
}));
vi.mock('../components/ui/Toast');

beforeEach(() => {
  vi.clearAllMocks();
  api.listVoiceDesigns.mockResolvedValue({ items: [], total: 0, nextCursor: null });
});

it('uses a selected preset, lets me edit the generated description, then saves and opens that design explicitly', async () => {
  const saved = { id: 'lantern', label: 'Lantern', brief: 'A warm story voice.', description: 'A warm low alto with measured, clear delivery.' };
  api.draftVoiceDesign.mockResolvedValue({ draft: { description: 'Warm low alto.' } });
  api.saveVoiceDesign.mockResolvedValue(saved);
  api.getVoiceDesign.mockResolvedValue(saved);
  render(<MemoryRouter initialEntries={['/catalog/voices/new']}><Routes>
    <Route path="/catalog/voices/:designId" element={<CatalogVoices />} />
  </Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Inspiration or brief'), { target: { value: saved.brief } });
  expect(screen.getByRole('button', { name: 'Draft direction' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Select test preset' }));
  fireEvent.click(screen.getByRole('button', { name: 'Draft direction' }));
  await waitFor(() => expect(screen.getByLabelText('Voice direction')).toHaveValue('Warm low alto.'));
  expect(api.draftVoiceDesign).toHaveBeenCalledWith(expect.objectContaining({ brief: saved.brief, providerId: 'fixture' }), { silent: true });
  expect(api.saveVoiceDesign).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: saved.label } });
  fireEvent.change(screen.getByLabelText('Voice direction'), { target: { value: saved.description } });
  fireEvent.click(screen.getByRole('button', { name: 'Save voice design' }));
  expect(await screen.findByRole('link', { name: 'Audition in Voice Studio' })).toHaveAttribute('href', '/voices/new?design=lantern');
  expect(api.saveVoiceDesign).toHaveBeenCalledWith(undefined, {
    label: saved.label, brief: saved.brief, description: saved.description,
  }, { silent: true });
});

it('keeps the search filter and applies the saved response to its visible list row', async () => {
  const item = { id: 'lantern', label: 'Lantern', brief: '', description: 'Warm low alto.' };
  const saved = { ...item, description: 'Warm alto with clear consonants.' };
  api.getVoiceDesign.mockResolvedValue(item);
  api.listVoiceDesigns.mockResolvedValue({ items: [item], total: 1, nextCursor: null });
  api.saveVoiceDesign.mockResolvedValue(saved);
  render(<MemoryRouter initialEntries={['/catalog/voices/lantern']}><Routes>
    <Route path="/catalog/voices/:designId" element={<CatalogVoices />} />
  </Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Search voices'), { target: { value: 'warm' } });
  await waitFor(() => expect(api.listVoiceDesigns).toHaveBeenLastCalledWith(
    expect.objectContaining({ q: 'warm' }), expect.any(Object),
  ));
  api.listVoiceDesigns.mockImplementationOnce(() => new Promise(() => {}));
  fireEvent.change(await screen.findByLabelText('Voice direction'), { target: { value: `${saved.description}  ` } });
  fireEvent.click(screen.getByRole('button', { name: 'Save voice design' }));
  expect(await screen.findByText(saved.description, { selector: 'span' })).toBeVisible();
  expect(screen.getByLabelText('Search voices')).toHaveValue('warm');
  expect(screen.getByLabelText('Voice direction')).toHaveValue(saved.description);
  expect(screen.getByRole('link', { name: 'Audition in Voice Studio' })).toBeVisible();
});

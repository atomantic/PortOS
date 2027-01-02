import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import CampaignPlannerPanel from './CampaignPlannerPanel.jsx';

const api = vi.hoisted(() => ({ getXAccounts: vi.fn(), createXDraft: vi.fn(), getVideoHistoryItem: vi.fn() }));
vi.mock('../../../services/apiX.js', () => api);
vi.mock('../../../services/apiImageVideo.js', async importOriginal => ({ ...(await importOriginal()), getVideoHistoryItem: api.getVideoHistoryItem }));
vi.mock('../../imageGen/GalleryImagePicker.jsx', () => ({ default: ({ open, onSelect }) => open && <button type="button" onClick={() => onSelect({ filename: 'gallery.png' })}>Select gallery image</button> }));

const project = {
  id: 'mv-fictional', name: 'Fictional Film', renderHistoryId: 'render-fictional',
  publishKit: { copy: { x: { hook: 'My film introduction', story: 'Existing long story' } } },
  makingOfStory: { items: [
    { id: 'a', kind: 'image', assetId: 'one.png', label: 'Reference image', role: 'reference', note: 'A note from the director.' },
    { id: 'b', kind: 'image', assetId: 'two.png', label: 'Final frame', role: 'final' },
    { id: 'c', kind: 'image', assetId: 'three.png', label: 'First pass', role: 'before' },
    { id: 'd', kind: 'image', assetId: 'four.png', label: 'Fourth frame', role: 'process' },
    { id: 'e', kind: 'video', assetId: 'vid-1', label: 'Footage' },
    { id: 'f', kind: 'image', assetId: '../invalid.png', label: 'Invalid' },
  ] },
};
const mount = (record = project) => render(<MemoryRouter><CampaignPlannerPanel project={record} /></MemoryRouter>);
const choose = id => fireEvent.change(screen.getByLabelText('Saved making-of image'), { target: { value: id } });
const add = () => fireEvent.click(screen.getByRole('button', { name: 'Add this image' }));
const open = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'X campaign planner' }));
  await screen.findByRole('option', { name: 'Example (@example)' });
  fireEvent.change(screen.getByLabelText('X account for this draft'), { target: { value: 'account-1' } });
};

describe('X campaign planner', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    api.getXAccounts.mockResolvedValue({ accounts: [{ id: 'account-1', label: 'Example', username: 'example', enabled: true }, { id: 'disabled', enabled: false }] });
    api.getVideoHistoryItem.mockResolvedValue({ id: 'render-fictional', filename: 'timeline-fictional final.mp4', fileSizeBytes: 1000 });
    api.createXDraft.mockResolvedValue({ id: 'draft-1', state: 'draft' });
  });

  it('preselects the only enabled X account, and asks when there are two', async () => {
    const { unmount } = mount();
    fireEvent.click(screen.getByRole('button', { name: 'X campaign planner' }));
    await screen.findByRole('option', { name: 'Example (@example)' });
    expect(screen.getByLabelText('X account for this draft')).toHaveValue('account-1');
    unmount();
    localStorage.clear();
    api.getXAccounts.mockResolvedValue({ accounts: ['one', 'two'].map(id => ({ id, label: id, username: id, enabled: true })) });
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'X campaign planner' }));
    await screen.findByRole('option', { name: 'one (@one)' });
    expect(screen.getByLabelText('X account for this draft')).toHaveValue('');
  });

  it('loads accounts only when opened and saves the native release master as a separate local draft', async () => {
    mount();
    expect(api.getXAccounts).not.toHaveBeenCalled();
    await open();
    expect(screen.getByLabelText('Release draft text')).toHaveValue('My film introduction');
    expect(screen.queryByText('Existing long story')).not.toBeInTheDocument();
    expect(await screen.findByLabelText('Video preview: timeline-fictional final.mp4')).toHaveAttribute('src', '/data/videos/timeline-fictional%20final.mp4');
    expect(api.getVideoHistoryItem).toHaveBeenCalledWith('render-fictional', expect.objectContaining({ signal: expect.any(AbortSignal), silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Save to X drafts' }));
    await screen.findByText(/Draft saved locally/);
    expect(api.createXDraft).toHaveBeenCalledWith({ accountId: 'account-1', body: 'My film introduction', pillar: 'Creative work', format: 'Native video', hookType: 'Release', attachments: [{ kind: 'video', ref: 'render-fictional' }] }, { silent: true });
    expect(screen.getByRole('link', { name: 'Open X drafts to edit and review' })).toHaveAttribute('href', '/x/account-1/drafts');
    fireEvent.click(screen.getByRole('button', { name: 'Discussion' }));
    expect(screen.getByLabelText('Discussion draft text')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Discussion draft text'), { target: { value: 'What do you notice about the lighting?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save to X drafts' }));
    await waitFor(() => expect(api.createXDraft).toHaveBeenCalledTimes(2));
    expect(api.createXDraft.mock.calls[1][0]).toMatchObject({ body: 'What do you notice about the lighting?', hookType: 'Discussion', attachments: [] });
  });

  it('requires a local master file with the exact history identity and retries a missing file without creating a draft', async () => {
    api.getVideoHistoryItem.mockResolvedValueOnce({ id: 'render-fictional', filename: 'timeline-fictional final.mp4' });
    mount(); await open();
    await screen.findByText('The selected master video is unavailable.');
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeDisabled();
    expect(screen.queryByLabelText(/Video preview/)).not.toBeInTheDocument();
    expect(api.createXDraft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(await screen.findByLabelText('Video preview: timeline-fictional final.mp4')).toHaveAttribute('src', '/data/videos/timeline-fictional%20final.mp4');
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeEnabled();
  });

  it('does not use a filename from a different saved film master even if the history file exists', async () => {
    mount({ ...project, source: { kind: 'film', filename: 'different.mp4' } }); await open();
    await screen.findByText('The selected master video is unavailable.');
    expect(screen.queryByLabelText(/Video preview/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeDisabled();
  });

  it('curates four unique images, keeps order and authored alt text, and never copies evidence without an explicit click', async () => {
    mount(); await open();
    fireEvent.click(screen.getByRole('button', { name: 'Visual craft' }));
    expect(screen.getByLabelText('Visual craft draft text')).toHaveValue('');
    expect(screen.queryByRole('option', { name: /Footage|Invalid/ })).not.toBeInTheDocument();
    choose('a'); add();
    expect(screen.getByRole('button', { name: 'Add this image' })).toBeDisabled();
    expect(screen.getByLabelText('Visual craft draft text')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Use saved X story' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Use saved note in draft' }));
    choose('b'); add(); choose('c'); add(); choose('d'); add();
    expect(screen.getByRole('button', { name: 'Choose gallery image' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Alt text for one.png'), { target: { value: 'x'.repeat(1001) } });
    expect(screen.getByLabelText('Alt text for one.png')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeDisabled();
    for (const ref of ['one', 'two', 'three', 'four']) fireEvent.change(screen.getByLabelText(`Alt text for ${ref}.png`), { target: { value: `Description of ${ref}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Move two.png earlier' }));
    expect(screen.getByText('First image preview').parentElement.querySelector('img')).toHaveAttribute('src', '/data/images/two.png');
    fireEvent.click(screen.getByRole('button', { name: 'Save to X drafts' }));
    await screen.findByText(/Draft saved locally/);
    expect(api.createXDraft.mock.calls[0][0]).toMatchObject({ body: 'A note from the director.', hookType: 'Visual craft', attachments: ['two', 'one', 'three', 'four'].map(ref => ({ kind: 'image', ref: `${ref}.png`, altText: `Description of ${ref}` })) });
  });

  it('supports film releases with actual gallery images, blocks stale masters, and preserves an unsaved draft after a save error', async () => {
    api.createXDraft.mockRejectedValueOnce(new Error('Gallery image was not found'));
    mount({ id: 'mp-fictional', name: 'Fictional Film', source: { kind: 'film', filename: 'film.mp4' }, renderHistoryId: 'render-fictional', renderDependencyState: { status: 'stale' } });
    await open();
    expect(screen.getByRole('button', { name: 'Save to X drafts' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Proof / receipt' }));
    fireEvent.change(screen.getByLabelText('Proof / receipt draft text'), { target: { value: 'A project artifact.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Choose gallery image' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select gallery image' }));
    fireEvent.change(screen.getByLabelText('Alt text for gallery.png'), { target: { value: 'An illustrated image.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save to X drafts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Gallery image was not found');
    expect(screen.getByLabelText('Proof / receipt draft text')).toHaveValue('A project artifact.');
    expect(screen.getByLabelText('Alt text for gallery.png')).toHaveValue('An illustrated image.');
  });
});

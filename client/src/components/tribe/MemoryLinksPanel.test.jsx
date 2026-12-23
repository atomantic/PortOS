import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../../services/apiTribe.js', () => ({
  getTribeMemoryLinks: vi.fn(),
  linkTribeMemory: vi.fn(),
  unlinkTribeMemory: vi.fn(),
}));
vi.mock('../../services/apiMemory.js', () => ({
  getMemories: vi.fn(),
  searchMemories: vi.fn(),
}));
vi.mock('./ContactForm', () => ({ default: () => null }));
vi.mock('./TouchpointsPanel', () => ({ default: () => null }));

import { getTribeMemoryLinks, linkTribeMemory } from '../../services/apiTribe.js';
import { getMemories, searchMemories } from '../../services/apiMemory.js';
import CirclePanel from './CirclePanel';

// The panel is mounted through CirclePanel because the per-person key lives there.
const panel = (draftId) => (
  <CirclePanel contacts={[]} filteredContacts={[]} draftId={draftId} query="" ringFilter="all" statusFilter="all" cardRefs={{ current: {} }} />
);
const picker = () => screen.getByLabelText('Brain memory');
const note = () => screen.getByLabelText('Why this memory matters');
const linked = (summary) => ({ links: [{ memoryId: `m-${summary}`, note: '', memory: { summary } }] });

const chooseAndAnnotate = async () => {
  await screen.findByRole('option', { name: 'Recent thing' });
  fireEvent.change(picker(), { target: { value: 'm-recent' } });
  fireEvent.change(note(), { target: { value: 'private note' } });
};

beforeEach(() => {
  vi.clearAllMocks();
  getMemories.mockResolvedValue({ memories: [{ id: 'm-recent', summary: 'Recent thing' }] });
  getTribeMemoryLinks.mockImplementation(async (id) => linked(`Link of ${id}`));
});

describe('MemoryLinksPanel', () => {
  it('shows no old link, choice or note after a switch whose link read fails', async () => {
    const view = render(panel('a'));
    await screen.findByText('Link of a');
    await chooseAndAnnotate();

    getTribeMemoryLinks.mockRejectedValue(new Error('down'));
    view.rerender(panel('b'));
    await act(async () => {});
    expect(screen.queryByText('Link of a')).toBeNull();
    expect(picker().value).toBe('');
    expect(note().value).toBe('');
  });

  it('never shows a late link response for A under B', async () => {
    let finish;
    linkTribeMemory.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const view = render(panel('a'));
    await chooseAndAnnotate();
    fireEvent.click(screen.getByRole('button', { name: 'Link Memory' }));

    view.rerender(panel('b'));
    await screen.findByText('Link of b');
    await act(async () => finish(linked('Late link for a')));
    expect(screen.queryByText('Late link for a')).toBeNull();
    expect(screen.getByText('Link of b')).toBeTruthy();
  });

  it('keeps the chosen memory when only the failed link read is retried', async () => {
    getTribeMemoryLinks.mockRejectedValueOnce(new Error('down'));
    render(panel('a'));
    await chooseAndAnnotate();
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await screen.findByText('Link of a');
    expect(picker().value).toBe('m-recent');
    expect(getMemories).toHaveBeenCalledTimes(1);
  });

  it('finds and links a memory outside the recent list', async () => {
    searchMemories.mockResolvedValue({ memories: [{ id: 'm-old', summary: 'Old thing' }] });
    linkTribeMemory.mockResolvedValue(linked('Old thing'));
    render(panel('a'));
    await screen.findByRole('option', { name: 'Recent thing' });

    fireEvent.change(screen.getByLabelText('Search memories'), { target: { value: ' old ' } });
    expect(searchMemories).not.toHaveBeenCalled();
    fireEvent.submit(screen.getByLabelText('Search memories').closest('form'));
    await screen.findByRole('option', { name: 'Old thing' });
    expect(searchMemories).toHaveBeenCalledWith('old', { limit: 25 }, { silent: true });

    fireEvent.change(picker(), { target: { value: 'm-old' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link Memory' }));
    await act(async () => {});
    expect(linkTribeMemory).toHaveBeenCalledWith('a', { memoryId: 'm-old', note: '' }, { silent: true });
  });
});

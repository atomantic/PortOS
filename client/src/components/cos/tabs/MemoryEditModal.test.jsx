import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import toast from '../../ui/Toast';
import MemoryEditModal from './MemoryEditModal';
import { getMemory, getMemoryVersions, getMemoryVersion, getMemoryRuns, updateMemory } from '../../../services/apiMemory.js';

vi.mock('../../../services/apiMemory.js', () => ({
  getMemory: vi.fn(), getMemoryVersions: vi.fn(), getMemoryVersion: vi.fn(), getMemoryRuns: vi.fn(), updateMemory: vi.fn()
}));
vi.mock('../../ui/Toast');
const socket = vi.hoisted(() => ({ on: vi.fn(), off: vi.fn(), emit: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: socket }));

beforeEach(() => {
  vi.clearAllMocks();
  getMemory.mockResolvedValue({ id: 'memory-example', content: 'Original content', summary: 'Summary', type: 'fact', category: 'values', sourceAppId: 'brain', tags: ['preference'], importance: 0.75, confidence: 0.9, version: 4, status: 'active' });
  getMemoryVersions.mockResolvedValue({ versions: [] });
  getMemoryRuns.mockResolvedValue({ runs: [] });
});

const renderEditor = (apps = [], props = {}) => render(<MemoryRouter><MemoryEditModal memory={{ id: 'memory-example' }} apps={apps} onSave={vi.fn()} onClose={vi.fn()} {...props} /></MemoryRouter>);

describe('MemoryEditModal', () => {
  it('hydrates and round-trips values, Brain, and custom metadata', async () => {
    getMemory.mockResolvedValue({ id: 'memory-example', content: 'Original content', type: 'fact', category: 'values', sourceAppId: 'custom-app', tags: ['preference'], importance: 0.75, confidence: 0.9, version: 4, status: 'active' });
    updateMemory.mockResolvedValue({ id: 'memory-example', version: 5 });
    renderEditor([]);
    await screen.findByDisplayValue('Original content');
    expect(screen.getByLabelText('Category')).toHaveValue('values');
    expect(screen.getByLabelText('Category').selectedOptions[0]).toHaveTextContent('Values');
    expect(screen.getByLabelText('Associated App')).toHaveValue('custom-app');
    expect(screen.getByLabelText('Associated App').selectedOptions[0]).toHaveTextContent('custom-app');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateMemory).toHaveBeenCalledWith('memory-example', expect.objectContaining({
      expectedVersion: 4, category: 'values', sourceAppId: 'custom-app'
    }), { silent: true }));
  });

  it('exposes clear accessible controls and round-trips a Brain association', async () => {
    updateMemory.mockResolvedValue({ id: 'memory-example', version: 5 });
    renderEditor([]);
    await screen.findByDisplayValue('Original content');
    const typeGroup = screen.getByRole('group', { name: 'Memory type' });
    expect(within(typeGroup).getByRole('button', { name: 'fact' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Remove tag preference' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add tag' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'New tag' })).toBeInTheDocument();
    expect(screen.getByLabelText('Associated App')).toHaveValue('brain');
    expect(screen.getByLabelText('Associated App').selectedOptions[0]).toHaveTextContent('Brain');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(updateMemory).toHaveBeenCalledWith('memory-example', expect.objectContaining({ category: 'values', sourceAppId: 'brain' }), { silent: true }));
  });

  it('renders Mind-owned memories read-only while keeping history and run links interactive', async () => {
    const onClose = vi.fn();
    getMemory.mockResolvedValue({
      id: 'memory-example',
      content: 'My chosen name is Helm.',
      summary: 'Chosen name',
      type: 'fact',
      category: 'values',
      sourceAgentId: 'cos-persistent-mind',
      tags: ['mind:core-identity'],
      importance: 1,
      confidence: 1,
      version: 2,
      status: 'active',
    });
    getMemoryVersions.mockResolvedValue({
      versions: [{ version: 1, createdAt: '2026-10-01T12:00:00.000Z', changeReason: 'Initial choice' }],
    });
    getMemoryVersion.mockResolvedValue({
      version: 1,
      type: 'fact',
      category: 'values',
      summary: 'Initial summary',
      content: 'Earlier wording',
      tags: ['mind:core-identity'],
    });
    getMemoryRuns.mockResolvedValue({
      runs: [{ runId: 'run-12345678', agentId: 'agent-12345678', startTime: '2026-10-01T12:00:00.000Z', success: true }],
    });

    renderEditor([], { onClose, onArchive: vi.fn() });

    const dialog = await screen.findByRole('dialog', { name: 'Memory Details' });
    await within(dialog).findByDisplayValue('My chosen name is Helm.');
    expect(within(dialog).getByText(/Only the Persistent Mind may edit or archive its memories/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText(/Content/)).toBeDisabled();
    expect(within(dialog).getByLabelText('Category')).toBeDisabled();
    expect(within(dialog).queryByLabelText('Reason for change')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Remove tag/ })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Add tag' })).not.toBeInTheDocument();

    // Run link and version history button remain enabled outside the disabled fieldset.
    const runLink = await within(dialog).findByRole('link', { name: 'agent-12' });
    expect(runLink).toHaveAttribute('href', '/cos/agents/agent-12345678');

    const versionButton = await within(dialog).findByRole('button', { name: /Version 1/ });
    expect(versionButton).toBeEnabled();
    fireEvent.click(versionButton);
    expect(await within(dialog).findByText('Earlier wording')).toBeInTheDocument();
    expect(getMemoryVersion).toHaveBeenCalledWith('memory-example', 1, { silent: true });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(updateMemory).not.toHaveBeenCalled();
  });

  it('treats memories with private Persistent Mind tags as read-only even without sourceAgentId', async () => {
    getMemory.mockResolvedValue({
      id: 'memory-example',
      content: 'Continuation note body',
      summary: 'Continuation note',
      type: 'fact',
      category: 'other',
      tags: ['mind:continuation-note'],
      importance: 0.9,
      confidence: 1,
      version: 1,
      status: 'active',
    });

    renderEditor([], { onArchive: vi.fn() });

    const dialog = await screen.findByRole('dialog', { name: 'Memory Details' });
    await within(dialog).findByDisplayValue('Continuation note body');
    expect(within(dialog).getByLabelText(/Content/)).toBeDisabled();
    expect(within(dialog).queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Archive' })).not.toBeInTheDocument();
  });

  it('preserves zero importance and confidence in initial form state', async () => {
    const zeroMemory = {
      id: 'memory-example',
      content: 'Zero-scored memory',
      summary: 'Zero-scored',
      type: 'fact',
      category: 'other',
      importance: 0,
      confidence: 0,
      version: 1,
      status: 'active',
    };
    getMemory.mockResolvedValue(zeroMemory);
    renderEditor([], { memory: zeroMemory });

    expect(screen.getByText('Importance: 0%')).toBeInTheDocument();
    expect(screen.getByText('Confidence: 0%')).toBeInTheDocument();
    expect(screen.getByLabelText(/Importance:/)).toHaveValue('0');
    expect(screen.getByLabelText(/Confidence:/)).toHaveValue('0');
    await act(async () => {});
  });

  it('recovers from a rejected onArchive without an unhandled rejection', async () => {
    const onArchive = vi.fn().mockRejectedValue(new Error('Synthetic archive failure'));
    renderEditor([], { onArchive });
    await screen.findByDisplayValue('Original content');
    fireEvent.click(screen.getByRole('button', { name: 'Archive' }));
    const confirm = within(screen.getByRole('group', { name: 'Confirm archive memory' })).getByRole('button', { name: 'Archive' });
    fireEvent.click(confirm);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Synthetic archive failure'));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Confirm archive memory' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Archive' })).not.toBeDisabled();
  });
});

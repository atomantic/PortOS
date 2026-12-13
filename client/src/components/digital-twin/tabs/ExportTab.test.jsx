import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinDocuments: vi.fn(),
  getDigitalTwinExportFormats: vi.fn(),
  exportSoul: vi.fn(),
}));

import { getDigitalTwinDocuments, getDigitalTwinExportFormats, exportSoul } from '../../../services/apiDigitalTwin.js';
import ExportTab from './ExportTab.jsx';

describe('ExportTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([{ id: 'doc-1', enabled: true, title: 'Example' }]);
    getDigitalTwinExportFormats.mockResolvedValue([]);
  });

  it('re-enables Generate Export after the export request fails', async () => {
    exportSoul.mockRejectedValueOnce(new Error('export unavailable'));

    render(<ExportTab />);
    const exportButton = await screen.findByRole('button', { name: 'Generate Export' });

    await act(async () => { fireEvent.click(exportButton); });

    expect(exportButton).toBeEnabled();
    expect(exportButton).toHaveTextContent('Generate Export');
  });

  it('fails the whole tab into a retry when the document read fails, and never exports an unseeded selection', async () => {
    getDigitalTwinDocuments.mockRejectedValueOnce(new Error('boom'));

    render(<ExportTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load export options');
    // Without the documents the selection would be empty, which exports EVERY document.
    expect(screen.queryByRole('button', { name: 'Generate Export' })).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(await screen.findByRole('button', { name: 'Generate Export' })).toBeEnabled();
    exportSoul.mockResolvedValueOnce({ content: 'x' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate Export' })); });
    await waitFor(() => expect(exportSoul).toHaveBeenCalledWith('system_prompt', ['doc-1'], false));
  });

  it('fails into a retry when only the formats read fails', async () => {
    getDigitalTwinExportFormats.mockRejectedValueOnce(new Error('boom'));

    render(<ExportTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load export options');
  });

  it('exposes the export format as a native radio group and exports the checked format (#22888)', async () => {
    const user = userEvent.setup();
    getDigitalTwinExportFormats.mockResolvedValue([
      { id: 'system_prompt', label: 'System Prompt', description: 'One prompt' },
      { id: 'json', label: 'JSON', description: 'Structured' },
    ]);
    exportSoul.mockResolvedValue({ content: 'x' });
    render(<ExportTab />);

    const group = await screen.findByRole('group', { name: 'Export Format' });
    const systemPrompt = await screen.findByRole('radio', { name: /System Prompt/ });
    const json = screen.getByRole('radio', { name: /JSON/ });
    expect(group).toContainElement(json);
    expect(systemPrompt).toBeChecked();
    expect(json).not.toBeChecked();

    await user.click(json);
    expect(json).toBeChecked();
    expect(systemPrompt).not.toBeChecked();

    // Arrow keys move the native radio selection.
    await user.keyboard('{ArrowUp}');
    expect(systemPrompt).toBeChecked();
    await user.keyboard('{ArrowDown}');
    expect(json).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Generate Export' }));
    await waitFor(() => expect(exportSoul).toHaveBeenCalledWith('json', ['doc-1'], false));
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();

    // Re-activating the already-checked format dismisses the previous result.
    await user.click(json);
    expect(json).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();

    // Keyboard reactivation (Space on the checked radio) dismisses it too.
    await user.click(screen.getByRole('button', { name: 'Generate Export' }));
    expect(await screen.findByRole('button', { name: 'Download' })).toBeInTheDocument();
    fireEvent.keyDown(json, { key: ' ' });
    expect(json).toBeChecked();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
  });
});

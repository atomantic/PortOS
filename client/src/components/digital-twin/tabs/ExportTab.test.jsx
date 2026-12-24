import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinDocuments: vi.fn(),
  getDigitalTwinExportFormats: vi.fn(),
  exportDigitalTwin: vi.fn(),
}));

import * as downloadBlobModule from '../../../lib/downloadBlob';
import { getDigitalTwinDocuments, getDigitalTwinExportFormats, exportDigitalTwin } from '../../../services/apiDigitalTwin.js';
import ExportTab from './ExportTab.jsx';

describe('ExportTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinDocuments.mockResolvedValue([{ id: 'doc-1', enabled: true, title: 'Example' }]);
    getDigitalTwinExportFormats.mockResolvedValue([]);
  });

  it('re-enables Generate Export after the export request fails', async () => {
    exportDigitalTwin.mockRejectedValueOnce(new Error('export unavailable'));

    render(<ExportTab />);
    const exportButton = await screen.findByRole('button', { name: 'Generate Export' });
    // The documents are selected one render after they arrive.
    await waitFor(() => expect(exportButton).toBeEnabled());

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
    exportDigitalTwin.mockResolvedValueOnce({ content: 'x' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Generate Export' })); });
    await waitFor(() => expect(exportDigitalTwin).toHaveBeenCalledWith('system_prompt', ['doc-1'], false));
  });

  it('announces a finished export, and nothing when the next one fails', async () => {
    exportDigitalTwin.mockResolvedValueOnce({ content: 'x', documentCount: 4 }).mockRejectedValueOnce(new Error('export unavailable'));
    render(<ExportTab />);
    const exportButton = await screen.findByRole('button', { name: 'Generate Export' });
    await waitFor(() => expect(exportButton).toBeEnabled());
    await act(async () => { fireEvent.click(exportButton); });
    expect(screen.getByText('Export ready: 4 documents')).toHaveAttribute('role', 'status');
    await act(async () => { fireEvent.click(exportButton); });
    expect(screen.queryByText(/Export ready/)).toBeNull();
  });

  it('drops the last export when the documents change', async () => {
    getDigitalTwinDocuments.mockResolvedValue([{ id: 'doc-1', enabled: true, title: 'Values' }, { id: 'doc-2', enabled: true, title: 'Diary' }]);
    exportDigitalTwin.mockResolvedValue({ content: 'text of both', documentCount: 2 });
    render(<ExportTab />);
    const exportButton = await screen.findByRole('button', { name: 'Generate Export' });
    await waitFor(() => expect(exportButton).toBeEnabled());
    fireEvent.click(exportButton);
    expect(await screen.findByText('text of both')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Diary/ }));
    expect(screen.queryByText('text of both')).toBeNull();
    expect(screen.queryByText(/Export ready/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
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
    exportDigitalTwin.mockResolvedValue({ content: 'x' });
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
    await waitFor(() => expect(exportDigitalTwin).toHaveBeenCalledWith('json', ['doc-1'], false));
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

  it('previews each Individual Files entry with its own content, Copy and Download (no combined content)', async () => {
    const user = userEvent.setup();
    const downloadSpy = vi.spyOn(downloadBlobModule, 'downloadBlob').mockImplementation(() => {});
    getDigitalTwinExportFormats.mockResolvedValue([{ id: 'individual', label: 'Individual Files', description: 'Separate' }]);
    exportDigitalTwin.mockResolvedValue({
      format: 'individual',
      files: [
        { filename: 'VALUES.md', title: 'Values', category: 'core', content: 'Be kind.' },
        { filename: 'STYLE.md', title: 'Style', category: 'core', content: 'Be brief.' },
      ],
      documentCount: 2,
      tokenEstimate: 10,
    });
    render(<ExportTab />);
    await user.click(await screen.findByRole('radio', { name: /Individual Files/ }));
    await user.click(screen.getByRole('button', { name: 'Generate Export' }));

    expect(await screen.findByText('Be kind.')).toBeInTheDocument();
    expect(screen.getByText('Be brief.')).toBeInTheDocument();
    expect(screen.queryByText('undefined')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Copy to clipboard' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Download STYLE.md' }));
    expect(downloadSpy).toHaveBeenCalledWith('Be brief.', 'STYLE.md', 'text/plain');
    downloadSpy.mockRestore();
  });

  it('leaves the test suite, which no export holds, out of the list, the default selection and All', async () => {
    getDigitalTwinDocuments.mockResolvedValue([
      { id: 'doc-1', enabled: true, title: 'Values', category: 'core' },
      { id: 'suite', enabled: true, title: 'Behavioral Test Suite', category: 'behavioral' },
    ]);
    render(<ExportTab />);

    expect(await screen.findByRole('heading', { name: 'Documents (1)' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /Behavioral Test Suite/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByRole('heading', { name: 'Documents (1)' })).toBeInTheDocument();
  });

  it('All also includes disabled documents, and disabled checkboxes stay locked while that is off', async () => {
    const user = userEvent.setup();
    getDigitalTwinDocuments.mockResolvedValue([
      { id: 'doc-1', enabled: true, title: 'On' },
      { id: 'doc-2', enabled: false, title: 'Off' },
    ]);
    getDigitalTwinExportFormats.mockResolvedValue([{ id: 'json', label: 'JSON', description: 'Structured' }]);
    exportDigitalTwin.mockResolvedValue({ content: 'x' });
    render(<ExportTab />);

    const off = await screen.findByRole('checkbox', { name: /Off/ });
    const includeDisabled = screen.getByRole('checkbox', { name: /Include disabled/ });
    expect(off).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(includeDisabled).toBeChecked();
    expect(off).toBeEnabled();
    expect(off).toBeChecked();
    expect(screen.getByRole('heading', { name: 'Documents (2)' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate Export' }));
    await waitFor(() => expect(exportDigitalTwin).toHaveBeenCalledWith('system_prompt', ['doc-1', 'doc-2'], true));

    await user.click(includeDisabled);
    expect(off).toBeDisabled();
    expect(off).not.toBeChecked();
    expect(screen.getByRole('heading', { name: 'Documents (1)' })).toBeInTheDocument();
  });
});

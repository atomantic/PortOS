/**
 * Models → Status answers "which models does this machine have" from a record the
 * server keeps, because the scan behind it is slow. The record only holds models
 * PortOS downloaded until one scan has verified it, so these tests pin when the
 * page scans by itself and that it never passes a partial list for the inventory.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const runSystemResourceReport = vi.fn();
const getTrackedModelInventory = vi.fn();
vi.mock('../../services/apiSystem.js', () => ({
  runSystemResourceReport: (...a) => runSystemResourceReport(...a),
  getTrackedModelInventory: (...a) => getTrackedModelInventory(...a),
  purgeDataCategory: vi.fn(),
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  deleteCachedModel: vi.fn(),
  deleteLora: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm.js', () => ({
  deleteLocalLlmModel: vi.fn(),
}));

vi.mock('../settings/MemoryManagement.jsx', () => ({ default: () => <div>residency panel</div> }));

import ModelStatusTab from './ModelStatusTab';

const REPORT = {
  generatedAt: '2026-08-21T00:00:00.000Z',
  inventorySource: 'scan',
  cleanupCandidates: [],
  sourceErrors: [],
  models: {
    downloaded: [{
      id: 'hf:models--example--model',
      name: 'example-model',
      backend: 'huggingface',
      sizeBytes: 2048,
      loaded: false,
    }],
    loaded: [],
    totals: { all: 2048 },
  },
};

const MANIFEST = {
  inventorySource: 'manifest',
  generatedAt: '2026-08-20T00:00:00.000Z',
  reconciledAt: '2026-08-20T00:00:00.000Z',
  cleanupCandidates: [],
  sourceErrors: [],
  models: {
    downloaded: [{
      id: 'lora:tracked-example.safetensors',
      name: 'tracked-example',
      backend: 'lora',
      sizeBytes: 512,
      loaded: false,
      installedAt: '2026-08-19T00:00:00.000Z',
      source: 'install',
    }],
    loaded: [],
    totals: { all: 512 },
  },
};

const EMPTY_MANIFEST = {
  inventorySource: 'manifest',
  generatedAt: null,
  reconciledAt: null,
  cleanupCandidates: [],
  sourceErrors: [],
  models: { downloaded: [], loaded: [], totals: { all: null } },
};

const renderTab = () => render(<MemoryRouter><ModelStatusTab /></MemoryRouter>);

describe('ModelStatusTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getTrackedModelInventory.mockResolvedValue(EMPTY_MANIFEST);
  });

  it('shows residency and the tracked inventory without scanning disk on mount', async () => {
    getTrackedModelInventory.mockResolvedValue(MANIFEST);
    renderTab();

    expect(screen.getByText('residency panel')).toBeInTheDocument();
    expect(await screen.findByText('tracked-example')).toBeInTheDocument();
    expect(runSystemResourceReport).not.toHaveBeenCalled();
    expect(screen.getByText(/Disk checked .* ago/i)).toBeInTheDocument();
    // A row PortOS installed itself reports when the weights actually landed.
    expect(screen.getByText(/installed .* ago/i)).toBeInTheDocument();
  });

  it('says "tracked since" for a row a scan adopted rather than claiming an install date', async () => {
    getTrackedModelInventory.mockResolvedValue({
      ...MANIFEST,
      models: {
        ...MANIFEST.models,
        downloaded: [{ ...MANIFEST.models.downloaded[0], source: 'scan' }],
      },
    });
    renderTab();

    // The weights may be years old; all PortOS knows is when it first looked.
    expect(await screen.findByText(/tracked since .* ago/i)).toBeInTheDocument();
    expect(screen.queryByText(/installed .* ago/i)).not.toBeInTheDocument();
  });

  it('verifies a record no scan has checked, once, and keeps its rows on screen meanwhile', async () => {
    let finishScan;
    getTrackedModelInventory.mockResolvedValue({ ...MANIFEST, reconciledAt: null, generatedAt: null });
    runSystemResourceReport.mockReturnValue(new Promise((resolve) => { finishScan = resolve; }));
    renderTab();

    expect(await screen.findByText(/only has models PortOS downloaded until the check finishes/i)).toBeInTheDocument();
    expect(screen.getByText('tracked-example')).toBeInTheDocument();
    expect(screen.getByText(/at least 512 B/)).toBeInTheDocument();

    await act(async () => finishScan(REPORT));
    expect(screen.getByText('example-model')).toBeInTheDocument();
    expect(screen.queryByText('tracked-example')).not.toBeInTheDocument();
    expect(screen.queryByText(/until the check finishes/i)).not.toBeInTheDocument();
    expect(runSystemResourceReport).toHaveBeenCalledTimes(1);
  });

  it('says the list is incomplete when that scan fails, and lets the user run it again', async () => {
    getTrackedModelInventory.mockResolvedValue({ ...MANIFEST, reconciledAt: null, generatedAt: null });
    runSystemResourceReport.mockRejectedValueOnce(new Error('Scan failed')).mockResolvedValueOnce(REPORT);
    renderTab();

    expect(await screen.findByText(/This list is incomplete/i)).toBeInTheDocument();
    expect(screen.getByText('tracked-example')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /rescan disk/i }));
    expect(await screen.findByText('example-model')).toBeInTheDocument();
  });

  it('checks the disk before it says anything about a machine with an empty record', async () => {
    runSystemResourceReport.mockResolvedValue(REPORT);
    renderTab();
    expect(await screen.findByText('example-model')).toBeInTheDocument();
    expect(runSystemResourceReport).toHaveBeenCalledTimes(1);
  });

  it('shows a failed record read as an error with Retry, not as an empty machine', async () => {
    getTrackedModelInventory.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(MANIFEST);
    renderTab();

    const error = await screen.findByRole('alert');
    expect(error).toHaveTextContent('Could not load the list of downloaded models');
    expect(screen.queryByText(/No downloaded models/i)).not.toBeInTheDocument();
    expect(runSystemResourceReport).not.toHaveBeenCalled();
    fireEvent.click(within(error).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('tracked-example')).toBeInTheDocument();
  });

  it('replaces the tracked list with a fresh scan when the user rescans', async () => {
    getTrackedModelInventory.mockResolvedValue(MANIFEST);
    runSystemResourceReport.mockResolvedValue(REPORT);
    renderTab();

    expect(await screen.findByText('tracked-example')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /rescan disk/i }));

    expect(await screen.findByText('example-model')).toBeInTheDocument();
    // The rescan is what drops a model deleted outside PortOS — a row that
    // survived it would still offer a delete button for weights that are gone.
    expect(screen.queryByText('tracked-example')).not.toBeInTheDocument();
  });
});

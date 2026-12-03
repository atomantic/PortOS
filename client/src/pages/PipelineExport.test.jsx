import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getPipelineSeries: vi.fn(),
  updatePipelineSeries: vi.fn(),
  fetchProseExport: vi.fn(),
  downloadBlob: vi.fn(),
  request: vi.fn(),
}));
vi.mock('../services/apiPipeline.js', () => ({
  getPipelineSeries: api.getPipelineSeries,
  updatePipelineSeries: api.updatePipelineSeries,
  fetchProseExport: api.fetchProseExport,
  PROSE_EXPORT_NO_CONTENT: 'PIPELINE_PROSE_EXPORT_NO_CONTENT',
}));
vi.mock('../lib/downloadBlob.js', () => ({ downloadBlob: api.downloadBlob }));
vi.mock('../services/apiCore.js', async importOriginal => ({
  ...(await importOriginal()),
  request: api.request,
}));
vi.mock('../components/ui/Toast');

import toast from '../components/ui/Toast';
import PipelineExport, { TRIM_SIZE_LABELS, FONT_LABELS } from './PipelineExport.jsx';
import { TRIM_SIZES, INTERIOR_FONTS } from '../lib/proseExportSettings.js';

// A trim size or font added server-side without a label here would render a blank option.
describe('PipelineExport labels', () => {
  it('has exactly one label per server trim size', () => {
    expect(Object.keys(TRIM_SIZE_LABELS).sort()).toEqual(Object.keys(TRIM_SIZES).sort());
  });

  it('has exactly one label per server interior font', () => {
    expect(Object.keys(FONT_LABELS).sort()).toEqual([...INTERIOR_FONTS].sort());
  });
});

const collectionPath = '/media/collections/sc-ser-1';
const noCollection = () => Object.assign(new Error('Collection not found'), { status: 404 });

describe('PipelineExport attribution rollup', () => {
  const image = {
    filename: 'img-1.png',
    provenance: { sources: [{ kind: 'model', id: 'model-a', name: 'Example Image Model', license: 'mit' }] },
  };
  const video = {
    id: 'video-1',
    filename: 'clip.mp4',
    provenance: { sources: [{ kind: 'model', id: 'model-b', name: 'Example Video Model', license: 'apache-2.0' }] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    api.getPipelineSeries.mockResolvedValue({ id: 'ser-1', name: 'Example Series' });
    api.request.mockImplementation(async path => {
      if (path === collectionPath) return { items: [{ kind: 'image', ref: image.filename }, { kind: 'video', ref: video.id }] };
      if (path === '/image-gen/gallery/lookup') return [image];
      if (path === '/video-gen/history?ids=video-1') return [video];
      throw new Error(`Unexpected request ${path}`);
    });
  });

  const renderPage = () => render(
    <MemoryRouter initialEntries={['/pipeline/series/ser-1/export']}>
      <Routes><Route path="/pipeline/series/:seriesId/export" element={<PipelineExport />} /></Routes>
    </MemoryRouter>,
  );

  it('shows a load error and retries the scoped lookup', async () => {
    api.request.mockRejectedValueOnce(new Error('Collection unavailable'));
    renderPage();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load attribution and licenses — Collection unavailable');
    expect(screen.queryByLabelText('Attribution and licenses')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByLabelText('Attribution and licenses')).toHaveTextContent('Example Image Model');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('requests only the series collection and its referenced media and shows their stamped licenses', async () => {
    renderPage();

    const rollup = await screen.findByLabelText('Attribution and licenses');
    expect(rollup).toHaveTextContent(/Example Image Model.*MIT/i);
    expect(rollup).toHaveTextContent(/Example Video Model.*Apache/i);
    expect(api.request.mock.calls).toEqual([
      [collectionPath, { silent: true }],
      ['/image-gen/gallery/lookup', { silent: true, method: 'POST', body: JSON.stringify({ filenames: [image.filename] }) }],
      ['/video-gen/history?ids=video-1', { silent: true }],
    ]);
  });

  it('shows the empty attribution state when the collection is missing', async () => {
    api.request.mockRejectedValueOnce(noCollection());
    renderPage();

    await screen.findByRole('button', { name: /Manuscript/ });
    expect(screen.queryByLabelText('Attribution and licenses')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(api.request.mock.calls).toEqual([[collectionPath, { silent: true }]]);
  });
});

describe('PipelineExport downloads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.getPipelineSeries.mockResolvedValue({ id: 'ser-1', name: 'Example Series' });
    api.request.mockRejectedValue(noCollection());
  });

  const renderPage = () => render(
    <MemoryRouter initialEntries={['/pipeline/ser-1/export']}>
      <Routes><Route path="/pipeline/:seriesId/export" element={<PipelineExport />} /></Routes>
    </MemoryRouter>,
  );

  it('warns only when the PDF reports substitutions', async () => {
    const blob = new Blob(['PDF']);
    const filename = 'example-series.pdf';
    api.fetchProseExport.mockResolvedValueOnce({ blob, filename, textSubstitutions: { total: 0, characters: [] } });
    renderPage();
    const button = await screen.findByRole('button', { name: /Print Interior/ });
    await userEvent.click(button);
    await vi.waitFor(() => expect(api.downloadBlob).toHaveBeenCalledWith(blob, filename));
    expect(toast.warning).not.toHaveBeenCalled();

    api.fetchProseExport.mockResolvedValueOnce({
      blob, filename, textSubstitutions: { total: 2, characters: [{ character: 'ř', count: 1 }, { character: '→', count: 1 }] },
    });
    await userEvent.click(button);
    await vi.waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      '2 characters could not be printed exactly in the PDF (for example ř, →)',
    ));
  });

  it('saves each successful download under the server filename', async () => {
    const blob = new Blob(['# Book']);
    api.fetchProseExport.mockResolvedValue({ blob, filename: 'example-series.md' });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Manuscript/ }));
    await vi.waitFor(() => expect(api.downloadBlob).toHaveBeenCalledWith(blob, 'example-series.md'));
    expect(api.fetchProseExport).toHaveBeenCalledWith('ser-1', 'md');

    api.fetchProseExport.mockResolvedValue({ blob, filename: 'example-series.epub' });
    await userEvent.click(screen.getByRole('button', { name: /ePub/ }));
    await vi.waitFor(() => expect(api.downloadBlob).toHaveBeenCalledWith(blob, 'example-series.epub'));
    expect(api.fetchProseExport).toHaveBeenLastCalledWith('ser-1', 'epub');

    api.fetchProseExport.mockResolvedValue({ blob, filename: 'example-series.pdf' });
    await userEvent.click(screen.getByRole('button', { name: /Print Interior/ }));
    await vi.waitFor(() => expect(api.downloadBlob).toHaveBeenCalledWith(blob, 'example-series.pdf'));
    expect(api.fetchProseExport).toHaveBeenLastCalledWith('ser-1', 'pdf');
  });

  it('explains a no-prose refusal with a link to the manuscript editor and starts no download', async () => {
    api.fetchProseExport.mockRejectedValue(Object.assign(new Error('No drafted prose'), { code: 'PIPELINE_PROSE_EXPORT_NO_CONTENT', status: 409 }));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Manuscript/ }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('no issue in this series has drafted prose');
    expect(screen.getByRole('link', { name: 'manuscript editor' })).toHaveAttribute('href', '/pipeline/series/ser-1/manuscript');
    expect(api.downloadBlob).not.toHaveBeenCalled();
  });

  it('shows other failures on the page and allows a retry that clears the error', async () => {
    api.fetchProseExport.mockRejectedValueOnce(Object.assign(new Error('Render crashed'), { status: 500 }));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /Print Interior/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Export failed: Render crashed. Try again.');

    const blob = new Blob(['pdf']);
    api.fetchProseExport.mockResolvedValueOnce({ blob, filename: 'a.pdf' });
    await userEvent.click(screen.getByRole('button', { name: /Print Interior/ }));
    await vi.waitFor(() => expect(api.downloadBlob).toHaveBeenCalledWith(blob, 'a.pdf'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('gates downloads on unsaved settings', async () => {
    renderPage();
    await userEvent.type(await screen.findByLabelText('Subtitle'), 'x');
    await userEvent.click(screen.getByRole('button', { name: /Manuscript/ }));
    expect(api.fetchProseExport).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import DevArtifactsPanel from './DevArtifactsPanel.jsx';
import { currentCastSetsSheet } from './stages/CastSetsStage.jsx';
import { _resetPdfExportAvailability } from './DevArtifactPdfButton.jsx';

const api = vi.hoisted(() => ({
  downloadMusicVideoDevArtifactPdf: vi.fn(),
  getMusicVideoPdfExportAvailability: vi.fn(async () => ({ available: true, reason: null })),
}));
vi.mock('../../services/apiMusicVideo.js', async (importOriginal) => ({ ...(await importOriginal()), ...api }));
const saved = vi.hoisted(() => ({ downloadBlob: vi.fn() }));
vi.mock('../../lib/downloadBlob.js', () => saved);

const sheet = { id: 'mvd-sheet', kind: 'cast-sets', title: 'Cast & Sets — Example', version: 3, status: 'pending', mimeType: 'text/html', updatedAt: '2026-01-01T00:00:00Z' };
const other = { id: 'mvd-other', kind: 'treatment', title: 'Treatment', version: 1, notes: [{ id: 'n1' }], status: 'pending', mimeType: 'text/html', updatedAt: '2026-01-02T00:00:00Z' };

describe('DevArtifactsPanel review badge', () => {
  // A version saved after the stage approved it must not read as awaiting review.
  it('shows the approved Cast & Sets sheet as Approved even when its latest version is pending', () => {
    const project = { id: 'mv-example', devArtifacts: [sheet, other], castAndSets: { status: 'approved', artifactId: sheet.id } };
    render(<DevArtifactsPanel project={project} busy={false} onOpen={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Open Cast & Sets.*Cast & Sets · v3 Approved/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Open Treatment.*v1 1 open note Pending review/ })).toBeTruthy();
  });

  it('keeps the sheet pending while its check-in is still in review', () => {
    const project = { id: 'mv-example', devArtifacts: [sheet], castAndSets: { status: 'review', artifactId: sheet.id } };
    render(<DevArtifactsPanel project={project} busy={false} onOpen={vi.fn()} />);
    expect(screen.getByRole('button', { name: /Open Cast & Sets/ }).textContent).toContain('Pending review');
  });
});

describe('DevArtifactsPanel tiles', () => {
  it('loads small previews for image and MP4 tiles, keeping the full file for the drawer', () => {
    const still = { id: 'mvd-still', kind: 'other', title: 'Still', version: 2, status: 'pending', mimeType: 'image/png', updatedAt: '2026-01-03T00:00:00Z' };
    const clip = { id: 'mvd-clip', kind: 'animatic', title: 'Clip', version: 1, status: 'pending', mimeType: 'video/mp4', updatedAt: '2026-01-03T00:00:00Z' };
    const { container } = render(<DevArtifactsPanel project={{ id: 'mv-example', devArtifacts: [still, clip] }} busy={false} onOpen={vi.fn()} />);
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual([
      '/api/music-video/mv-example/dev-artifacts/mvd-still/file?version=2&size=thumb',
      '/api/music-video/mv-example/dev-artifacts/mvd-clip/file?version=1&size=thumb',
    ]);
    expect(container.querySelector('video')).toBeNull();
  });
});

describe('DevArtifactsPanel PDF export', () => {
  const image = { id: 'mvd-still', kind: 'other', title: 'Still', version: 1, status: 'pending', mimeType: 'image/png', updatedAt: '2026-01-03T00:00:00Z' };

  it('saves the shown version of an HTML sheet as the PDF the server named, and offers none for an image', async () => {
    const blob = new Blob(['%PDF-']);
    api.downloadMusicVideoDevArtifactPdf.mockResolvedValueOnce({ blob, filename: 'Cast-and-Sets-Example-v3.pdf' });
    const project = { id: 'mv-example', devArtifacts: [sheet, image] };
    render(<DevArtifactsPanel project={project} busy={false} onOpen={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Export PDF: Still/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF: Cast & Sets — Example v3' }));
    await waitFor(() => expect(saved.downloadBlob).toHaveBeenCalledWith(blob, 'Cast-and-Sets-Example-v3.pdf'));
    expect(api.downloadMusicVideoDevArtifactPdf).toHaveBeenCalledWith('mv-example', 'mvd-sheet', 3, { silent: true });
  });

  it('disables export with the host reason when this PortOS host cannot print', async () => {
    _resetPdfExportAvailability();
    api.getMusicVideoPdfExportAvailability.mockResolvedValueOnce({ available: false, reason: 'PDF export runs in the sandboxed preview browser. No jail here.' });
    render(<DevArtifactsPanel project={{ id: 'mv-example', devArtifacts: [sheet] }} busy={false} onOpen={vi.fn()} />);
    const button = screen.getByRole('button', { name: 'Export PDF: Cast & Sets — Example v3' });
    await waitFor(() => expect(button.disabled).toBe(true));
    expect(screen.getByText('PDF export runs in the sandboxed preview browser. No jail here.').id).toBe(button.getAttribute('aria-describedby'));
    _resetPdfExportAvailability();
  });

  it('exports the sheet the Cast & Sets stage names, only when it is a live HTML file', () => {
    expect(currentCastSetsSheet({ devArtifacts: [sheet, other], castAndSets: { artifactId: sheet.id } })).toBe(sheet);
    expect(currentCastSetsSheet({ devArtifacts: [{ ...sheet, deleted: true }], castAndSets: { artifactId: sheet.id } })).toBeNull();
    expect(currentCastSetsSheet({ devArtifacts: [image], castAndSets: { artifactId: image.id } })).toBeNull();
    expect(currentCastSetsSheet({ devArtifacts: [sheet] })).toBeNull();
  });
});

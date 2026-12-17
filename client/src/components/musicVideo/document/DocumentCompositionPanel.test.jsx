import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getMusicVideoCompositionDocument: vi.fn(),
  uploadMusicVideoMark: vi.fn(), authorMusicVideoMark: vi.fn(), renameMusicVideoMark: vi.fn(), deleteMusicVideoMark: vi.fn(),
  musicVideoMarkPreviewUrl: vi.fn(),
  startMusicVideoCompositionTemplate: vi.fn(),
  upgradeMusicVideoCompositionEngine: vi.fn(),
  importMusicVideoCompositionZip: vi.fn(),
  importMusicVideoCompositionDirectory: vi.fn(),
  getMusicVideoCompositionExport: vi.fn(),
  detachMusicVideoCompositionDocument: vi.fn(),
  getMusicVideoMixedMediaCandidate: vi.fn(),
  generateMusicVideoMixedMediaDocument: vi.fn(),
  regenerateMusicVideoMixedMediaSection: vi.fn(),
  acceptMusicVideoMixedMediaDocument: vi.fn(),
  discardMusicVideoMixedMediaDocument: vi.fn(),
  reviseMusicVideoMixedMediaEvents: vi.fn(),
  updateMusicVideoProject: vi.fn(),
}));
vi.mock('../../../services/apiMusicVideo.js', () => api);
// The shared Film style picker reads the catalog through the api barrel.
vi.mock('../../../services/apiCodeAnimation.js', () => ({
  listFilmStyles: vi.fn(async () => [{ id: 'example-style', label: 'Example style', summary: 'A fixture style.', nativeMoves: [] }]),
  getFilmStyle: vi.fn(async () => ({ id: 'example-style', nativeMoves: [] })),
}));
const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../CompositionPreviewPlayer.jsx', () => ({ default: ({ documentVersion, seekRequest }) => <div>{documentVersion ? `Revision ${documentVersion.directory} at ${seekRequest.t}s` : 'Candidate preview'}</div> }));
vi.mock('../../ui/Toast');

import { openDisclosure } from '../../../test/openDisclosure.js';
import DocumentCompositionPanel from './DocumentCompositionPanel.jsx';

const DOCUMENT = { directory: 'music-video/mv-1/composition/doc-a', entry: 'index.html', updatedAt: '2026-01-01T00:00:00.000Z', source: { kind: 'template', name: 'layered' }, files: 9, bytes: 90000 };
const bare = { id: 'mv-1', name: 'Example', updatedAt: '2026-01-01T00:00:00.000Z', composition: { mode: 'document' } };
const attached = { ...bare, composition: { mode: 'document', document: DOCUMENT } };
const generated = { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-generated', source: { kind: 'generated', name: 'Mixed-media composition' } };
const withCandidate = { ...bare, composition: { mode: 'document', document: DOCUMENT, documentDraft: generated } };

afterEach(() => { vi.useRealTimers(); });

beforeEach(() => {
  localStorage.clear();
  for (const fn of Object.values(api)) fn.mockReset();
  getSettings.mockReset();
  getActiveProvider.mockReset();
  localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'stub-provider', providerName: 'Stub Provider', model: 'fixture-model', effort: '' }));
  getActiveProvider.mockResolvedValue({ id: 'stub-provider', name: 'Stub Provider' });
  api.startMusicVideoCompositionTemplate.mockResolvedValue({ project: attached, document: DOCUMENT });
  api.detachMusicVideoCompositionDocument.mockResolvedValue({ project: bare });
});

describe('DocumentCompositionPanel', () => {
  it('previews project marks and sends the original description through the selected authoring model', async () => {
    const mark = { id: 'mark-dot', name: 'Dot', svg: '<svg viewBox="0 0 2 2"><circle cx="1" cy="1" r="1"/></svg>' };
    api.musicVideoMarkPreviewUrl.mockReturnValue('/api/example/preview');
    api.authorMusicVideoMark.mockResolvedValue({ project: bare });
    const onProject = vi.fn();
    render(<DocumentCompositionPanel project={{ ...bare, marks: [mark] }} onProject={onProject} onSave={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: Stub Provider · fixture-model/ })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Marks (1/24)'));
    expect(screen.getByAltText('Dot').getAttribute('src')).toBe('/api/example/preview');
    const description = '  A four-point compass  ';
    fireEvent.change(screen.getByLabelText('New mark name'), { target: { value: 'Compass' } });
    fireEvent.change(screen.getByLabelText('Describe the original mark'), { target: { value: description } });
    fireEvent.click(screen.getByRole('button', { name: 'Author original mark' }));
    await waitFor(() => expect(api.authorMusicVideoMark).toHaveBeenCalledWith('mv-1', {
      providerId: 'stub-provider', model: 'fixture-model', name: 'Compass', description,
    }, { silent: true }));
    expect(onProject).toHaveBeenCalledWith(bare);
  });

  it('generates with the global default model when clicked', async () => {
    const props = { project: bare, onProject: vi.fn(), onSave: vi.fn() };
    render(<DocumentCompositionPanel {...props} />);
    expect(await screen.findByRole('button', { name: /Default model: Stub Provider · fixture-model/ })).toBeInTheDocument();
    const generate = screen.getByRole('button', { name: 'Generate mixed-media composition' });
    expect(generate.disabled).toBe(false);
    api.generateMusicVideoMixedMediaDocument.mockResolvedValue({ project: bare });
    fireEvent.click(generate);
    await waitFor(() => expect(api.generateMusicVideoMixedMediaDocument).toHaveBeenCalledWith('mv-1', { providerId: 'stub-provider', model: 'fixture-model' }, { silent: true }));
  });

  it('authors a code-only project and previews and accepts a Three.js scene candidate', async () => {
    const saved = { ...bare, mediaMode: 'code-only' };
    api.updateMusicVideoProject.mockResolvedValue(saved);
    api.generateMusicVideoMixedMediaDocument.mockResolvedValue({ project: { ...saved, composition: { ...saved.composition, documentDraft: generated } } });
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({ candidate: generated, source: generated, stale: false, sections: [{ id: 'world', label: 'World' }] });
    api.acceptMusicVideoMixedMediaDocument.mockResolvedValue({ project: { ...saved, composition: { ...saved.composition, document: generated } } });
    const onProject = vi.fn();
    const view = render(<DocumentCompositionPanel project={saved} onProject={onProject} onSave={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: Stub Provider · fixture-model/ })).toBeInTheDocument();
    await openDisclosure('Document source');
    expect(screen.queryByLabelText('Design and composition media')).toBeNull(); // media mode is chosen in Setup only
    expect(screen.getByLabelText('Authoring renderer').value).toBe('three');
    fireEvent.click(screen.getByRole('button', { name: 'Generate authored 3D composition' }));
    await waitFor(() => expect(api.generateMusicVideoMixedMediaDocument).toHaveBeenCalledWith('mv-1', { providerId: 'stub-provider', model: 'fixture-model' }, { silent: true }));
    const next = onProject.mock.calls.at(-1)[0];
    view.rerender(<DocumentCompositionPanel project={next} onProject={onProject} onSave={vi.fn()} />);
    await screen.findByText('Candidate preview');
    fireEvent.click(await screen.findByRole('button', { name: /Accept/ }));
    await waitFor(() => expect(api.acceptMusicVideoMixedMediaDocument).toHaveBeenCalled());
  });

  it('gates authoring on saved event bindings and sends an event-only revision against the reviewed document', async () => {
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({ candidate: generated, source: generated, stale: true, eventRevisionAvailable: true,
      sections: [{ id: 'verse', label: 'Verse', startSec: 0, endSec: 10 }] });
    let finishSave;
    api.updateMusicVideoProject.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    const onProject = vi.fn();
    const { rerender } = render(<DocumentCompositionPanel project={withCandidate} onProject={onProject} onSave={vi.fn()} />);
    const revise = await screen.findByRole('button', { name: 'Revise events only' });
    await waitFor(() => expect(revise.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Add narrative event' }));
    expect(screen.getByRole('button', { name: 'Regenerate document' }).disabled).toBe(true);
    expect(revise.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save event bindings' }));
    await waitFor(() => expect(api.updateMusicVideoProject).toHaveBeenCalledTimes(1));
    const saved = { ...withCandidate, updatedAt: '2026-01-02', composition: api.updateMusicVideoProject.mock.calls[0][1].composition };
    expect(saved.composition.narrativeEvents[0]).toMatchObject({ kind: 'reveal', anchor: { kind: 'time', atSec: 0 } });
    expect(revise.disabled).toBe(true);
    finishSave(saved);
    await waitFor(() => expect(onProject).toHaveBeenCalledWith(saved));
    rerender(<DocumentCompositionPanel project={saved} onProject={onProject} onSave={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Revise events only' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Revise events only' }));
    await waitFor(() => expect(api.reviseMusicVideoMixedMediaEvents).toHaveBeenCalledWith('mv-1', {
      providerId: 'stub-provider', model: 'fixture-model', expectedDraft: generated.directory,
    }, { silent: true }));
    expect(api.generateMusicVideoMixedMediaDocument).not.toHaveBeenCalled();
  });

  it('saves a film style grammar on the composition and clears it by omitting the key', async () => {
    const styled = { ...attached, composition: { ...attached.composition, styleGrammarId: 'example-style' } };
    api.updateMusicVideoProject.mockResolvedValueOnce(styled).mockResolvedValueOnce(attached);
    const onProject = vi.fn();
    const view = render(<DocumentCompositionPanel project={attached} onProject={onProject} onSave={vi.fn()} />);
    await screen.findByRole('option', { name: 'Example style' });
    fireEvent.change(screen.getByLabelText(/^film style/i), { target: { value: 'example-style' } });
    await waitFor(() => expect(onProject).toHaveBeenCalledWith(styled));
    expect(api.updateMusicVideoProject.mock.calls[0][1].composition).toMatchObject({ mode: 'document', styleGrammarId: 'example-style' });
    view.rerender(<DocumentCompositionPanel project={styled} onProject={onProject} onSave={vi.fn()} />);
    await waitFor(() => expect(screen.getByLabelText(/^film style/i).value).toBe('example-style'));
    fireEvent.change(screen.getByLabelText(/^film style/i), { target: { value: '' } });
    await waitFor(() => expect(api.updateMusicVideoProject).toHaveBeenCalledTimes(2));
    expect(api.updateMusicVideoProject.mock.calls[1][1].composition).not.toHaveProperty('styleGrammarId');
  });

  it('starts from the template in one click when nothing is attached', async () => {
    const onProject = vi.fn();
    render(<DocumentCompositionPanel project={bare} onProject={onProject} onSave={vi.fn()} />);
    await openDisclosure('Document source');
    fireEvent.click(screen.getByRole('button', { name: /Start from template/ }));
    await waitFor(() => expect(onProject).toHaveBeenCalledWith(attached));
    expect(api.startMusicVideoCompositionTemplate).toHaveBeenCalledWith('mv-1', 'layered', { silent: true });
  });

  // Changing template must not reuse the confirmation for a different replacement.
  it('selects cel and requires a fresh replacement confirmation after changing template', async () => {
    render(<DocumentCompositionPanel project={attached} onProject={vi.fn()} onSave={vi.fn()} />);
    await openDisclosure('Document source');
    fireEvent.click(screen.getByRole('button', { name: /Replace with template/ }));
    fireEvent.change(screen.getByLabelText('Template'), { target: { value: 'cel' } });
    fireEvent.click(screen.getByRole('button', { name: /Replace with template/ }));
    expect(api.startMusicVideoCompositionTemplate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Click again to replace/ }));
    await waitFor(() => expect(api.startMusicVideoCompositionTemplate).toHaveBeenCalledWith('mv-1', 'cel', { silent: true }));
  });

  it('shows the attached document and asks twice before replacing or detaching it', async () => {
    const onProject = vi.fn();
    render(<DocumentCompositionPanel project={attached} onProject={onProject} onSave={vi.fn()} />);
    await openDisclosure('Document source');
    // The source summary is folded into the Document source section header; file count sits in the panel header.
    expect(screen.getByText('template · layered')).toBeTruthy();
    expect(screen.getByText(/9 files/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Replace with template/ }));
    expect(api.startMusicVideoCompositionTemplate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Click again to replace/ }));
    await waitFor(() => expect(api.startMusicVideoCompositionTemplate).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: /^Detach/ }));
    expect(api.detachMusicVideoCompositionDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Click again to detach/ }));
    await waitFor(() => expect(onProject).toHaveBeenLastCalledWith(bare));
  });

  it('updates untouched HUD fields after undo and saves the local edit over the latest manifest', async () => {
    const onSave = vi.fn(async () => true);
    const panel = overlay => <DocumentCompositionPanel project={{ ...attached, composition: { ...attached.composition, overlay } }}
      onProject={vi.fn()} onSave={onSave} />;
    const { rerender } = render(panel({ enabled: true, timecodeStartSec: 3, titleLines: ['Original'] }));
    const title = screen.getByLabelText(/Title lines/);
    fireEvent.change(title, { target: { value: 'Local title' } });
    const overlay = { enabled: false, timecode: false, timecodeStartSec: 12, titleLines: ['Restored'], ticker: ['New ticker'],
      meter: { label: 'Fuel', keyframes: [[1, 90]] } };
    rerender(panel(overlay));
    expect(title).toHaveValue('Local title');
    expect(screen.getByLabelText(/Timecode starts/)).toHaveValue(12);
    expect(screen.getByLabelText(/Ticker/)).toHaveValue('New ticker');
    expect(screen.getByLabelText('Meter label')).toHaveValue('Fuel');
    expect(screen.getByLabelText(/Meter keyframes/)).toHaveValue('1 = 90');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.blur(title);
    expect(onSave).toHaveBeenCalledWith({ composition: expect.objectContaining({ document: DOCUMENT, overlay: { ...overlay, titleLines: ['Local title'] } }) });
    await act(async () => {});
    rerender(panel({ ...overlay, titleLines: ['Next title'] }));
    expect(title).toHaveValue('Next title');
  });

  it('associates each HUD label with the field in its own panel', async () => {
    const props = { project: attached, onProject: vi.fn(), onSave: vi.fn() };
    render(<><DocumentCompositionPanel {...props} /><DocumentCompositionPanel {...props} /></>);
    const panels = screen.getAllByRole('region', { name: 'Composition document' });
    const hudInputs = panels.map((panel) => within(panel).getByLabelText('Show HUD'));
    expect(hudInputs[0].id).not.toBe(hudInputs[1].id);
    for (const input of hudInputs) expect(input.labels[0]).toHaveAttribute('for', input.id);
    await act(async () => {});
  });

  it('clears a file-list error as soon as the files section is reopened', async () => {
    let resolveRetry;
    api.getMusicVideoCompositionDocument.mockRejectedValueOnce(new Error('Could not read files'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    render(<DocumentCompositionPanel project={attached} onProject={vi.fn()} onSave={vi.fn()} />);
    const summary = screen.getByText('Files');
    fireEvent.click(summary);
    expect(await screen.findByText('Could not read files')).toBeInTheDocument();

    fireEvent.click(summary);
    await waitFor(() => expect(summary.closest('details')).not.toHaveAttribute('open'));
    fireEvent.click(summary);
    await waitFor(() => expect(screen.queryByText('Could not read files')).toBeNull());
    await act(async () => resolveRetry({ available: true, files: [{ path: 'index.html', bytes: 16 }] }));
    expect(screen.getByText('index.html')).toBeInTheDocument();
  });

  it('updates the existing layered engine against its selected document revision', async () => {
    const updated = { ...attached, composition: { ...attached.composition,
      document: { ...DOCUMENT, directory: 'music-video/mv-1/composition/doc-updated' } } };
    api.upgradeMusicVideoCompositionEngine.mockResolvedValue({ project: updated, changed: true });
    const onProject = vi.fn();
    render(<DocumentCompositionPanel project={attached} onProject={onProject} onSave={vi.fn()} />);
    await openDisclosure('Document source');
    fireEvent.click(screen.getByRole('button', { name: 'Update layered engine' }));
    await waitFor(() => expect(api.upgradeMusicVideoCompositionEngine).toHaveBeenCalledWith('mv-1', DOCUMENT.directory, { silent: true }));
    expect(onProject).toHaveBeenCalledWith(updated);
  });

  it('expires the replace and detach confirmations after 5 seconds without acting', async () => {
    vi.useFakeTimers();
    render(<DocumentCompositionPanel project={attached} onProject={vi.fn()} onSave={vi.fn()} />);
    await act(async () => {}); // settle the film style catalog load
    await openDisclosure('Document source');

    fireEvent.click(screen.getByRole('button', { name: /Replace with template/ }));
    expect(screen.getByRole('button', { name: /Click again to replace/ })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(4900); });
    expect(screen.getByRole('button', { name: /Click again to replace/ })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByRole('button', { name: /Click again to replace/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Replace with template/ })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /^Detach/ }));
    expect(screen.getByRole('button', { name: /Click again to detach/ })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(5100); });
    expect(screen.queryByRole('button', { name: /Click again to detach/ })).toBeNull();

    expect(api.startMusicVideoCompositionTemplate).not.toHaveBeenCalled();
    expect(api.detachMusicVideoCompositionDocument).not.toHaveBeenCalled();
  });

  it('opens candidate review automatically when a candidate exists', async () => {
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({ candidate: generated, source: generated, stale: false,
      sections: [{ id: 'verse', label: 'Verse', startSec: 0, endSec: 10 }] });
    const { container } = render(<DocumentCompositionPanel project={withCandidate} onProject={vi.fn()} onSave={vi.fn()} />);
    await screen.findByRole('button', { name: 'Accept reviewed version' });
    expect(container.querySelector('#mv-doc-candidate').open).toBe(true);
  });

  it('keeps the active document while a generated candidate is reviewed and explicitly accepted', async () => {
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({
      candidate: generated, source: generated, stale: false, providerId: 'stub-provider', model: 'fixture-model',
      sections: [{ id: 'verse', label: 'Verse', startSec: 0, endSec: 10 }],
    });
    api.acceptMusicVideoMixedMediaDocument.mockResolvedValue({ project: { ...bare, composition: { mode: 'document', document: generated } } });
    const onProject = vi.fn();
    render(<DocumentCompositionPanel project={withCandidate} onProject={onProject} onSave={vi.fn()} />);
    expect(await screen.findByText('Candidate preview')).toBeTruthy();
    expect(api.acceptMusicVideoMixedMediaDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Accept reviewed version' }));
    await waitFor(() => expect(api.acceptMusicVideoMixedMediaDocument).toHaveBeenCalledWith('mv-1', generated.directory, { silent: true }));
    expect(onProject).toHaveBeenCalled();
  });

  it('sends exact director notes and reopens the saved section version after reload', async () => {
    const section = { id: 'constructor', label: 'Verse', startSec: 10 };
    const note = '  Draw the mark.\nHold on the downbeat.  ';
    const revision = { directory: generated.directory, parentDirectory: DOCUMENT.directory, createdAt: generated.updatedAt,
      providerId: 'stub-provider', model: 'fixture-model', note, sections: [section] };
    const accepted = { ...bare, composition: { ...bare.composition,
      document: { ...generated, directory: 'music-video/mv-1/composition/doc-newer', revisionNotes: [revision] } } };
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({ candidate: generated, source: generated, stale: false, sections: [section] });
    api.regenerateMusicVideoMixedMediaSection.mockResolvedValue({ project: withCandidate });
    api.generateMusicVideoMixedMediaDocument.mockResolvedValue({ project: withCandidate });
    const props = { onProject: vi.fn(), onSave: vi.fn() };
    const view = render(<DocumentCompositionPanel {...props} project={withCandidate} />);
    await screen.findByRole('button', { name: 'Regenerate document' });
    fireEvent.change(screen.getByLabelText('Document director note (optional)'), { target: { value: note } });
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate document' }));
    await waitFor(() => expect(api.generateMusicVideoMixedMediaDocument).toHaveBeenCalledWith('mv-1', {
      providerId: 'stub-provider', model: 'fixture-model', note,
    }, { silent: true }));
    await waitFor(() => expect(screen.getByLabelText('Document director note (optional)').value).toBe(''));
    fireEvent.change(screen.getByLabelText('Section to revise'), { target: { value: section.id } });
    fireEvent.change(screen.getByLabelText('Section director note (optional)'), { target: { value: note } });
    fireEvent.click(screen.getByRole('button', { name: 'Regenerate section' }));
    await waitFor(() => expect(api.regenerateMusicVideoMixedMediaSection).toHaveBeenCalledWith('mv-1', section.id, {
      providerId: 'stub-provider', model: 'fixture-model', expectedDraft: generated.directory, note,
    }, { silent: true }));

    view.unmount();
    api.getMusicVideoMixedMediaCandidate.mockResolvedValue({ candidate: null, source: accepted.composition.document, stale: false, sections: [section] });
    render(<DocumentCompositionPanel {...props} project={accepted} />);
    await act(async () => {});
    await openDisclosure('Director notes');
    const history = screen.getByText('Director notes').closest('details');
    expect(within(history).getByRole('heading', { name: 'Verse' })).toBeTruthy();
    expect(within(history).getByText(note, { normalizer: (value) => value }).textContent).toBe(note);
    fireEvent.click(within(history).getByRole('button', { name: 'Open version' }));
    expect(within(history).getByText(`Revision ${generated.directory} at 10s`)).toBeTruthy();
    fireEvent.click(within(history).getByRole('button', { name: 'Close version' }));
    expect(within(history).queryByText(`Revision ${generated.directory} at 10s`)).toBeNull();
  });

  it('does not regenerate a section removed by a refreshed candidate timeline', async () => {
    const next = { ...generated, directory: 'music-video/mv-1/composition/doc-next' };
    api.getMusicVideoMixedMediaCandidate
      .mockResolvedValueOnce({ candidate: generated, source: generated, stale: false,
        sections: [{ id: 'verse', label: 'Verse', startSec: 0, endSec: 10 }] })
      .mockResolvedValueOnce({ candidate: next, source: next, stale: false,
        sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 10 }] });
    const { rerender } = render(<DocumentCompositionPanel project={withCandidate} onProject={vi.fn()} onSave={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('Section to revise'), { target: { value: 'verse' } });
    expect(screen.getByRole('button', { name: 'Regenerate section' }).disabled).toBe(false);
    rerender(<DocumentCompositionPanel project={{ ...withCandidate, updatedAt: '2026-01-02T00:00:00.000Z',
      composition: { ...withCandidate.composition, documentDraft: next } }} onProject={vi.fn()} onSave={vi.fn()} />);
    await waitFor(() => expect(api.getMusicVideoMixedMediaCandidate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Regenerate section' }).disabled).toBe(true));
    expect(screen.getByLabelText('Section to revise').value).toBe('');
    expect(api.regenerateMusicVideoMixedMediaSection).not.toHaveBeenCalled();
  });
});

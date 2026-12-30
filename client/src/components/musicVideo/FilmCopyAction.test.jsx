import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
import { createMusicVideoFilmCopy, previewMusicVideoFilmCopy } from '../../services/apiMusicVideo.js';
import ProjectManageActions from './ProjectManageActions.jsx';

vi.mock('../../services/apiMusicVideo.js', () => ({ previewMusicVideoFilmCopy: vi.fn(), createMusicVideoFilmCopy: vi.fn() }));
vi.mock('./ProjectCuts.jsx', () => ({ default: () => null }));

const project = { id: 'example', updatedAt: 'v1', composition: { mode: 'composed' } };
const report = {
  title: 'Sample Film', revision: 'checked-revision', filmId: null, shotCount: 5, clipCount: 4, stillCount: 1, takeCount: 12,
  approvedCount: 2, songStartSec: 6.5, durationSec: 90, creditsSec: 4, warnings: ['Recheck the transitions.'], blockers: [],
};
const settings = (source = project, saving = false) => <MemoryRouter><ProjectManageActions project={source} saving={saving} /></MemoryRouter>;
const button = (name) => screen.getByRole('button', { name });
const preview = () => fireEvent.click(button('Create Film…'));
const createButton = () => button('Create Film copy');

beforeEach(() => {
  vi.resetAllMocks();
  previewMusicVideoFilmCopy.mockResolvedValue(report);
});

describe('Film copy in Project settings', () => {
  it('checks compatibility on demand and creates a separate Film only for the reviewed revision', async () => {
    const copy = Promise.withResolvers();
    createMusicVideoFilmCopy.mockReturnValue(copy.promise);
    render(settings());
    expect(previewMusicVideoFilmCopy).not.toHaveBeenCalled();
    preview();
    await screen.findByText(report.title);
    expect(previewMusicVideoFilmCopy).toHaveBeenCalledWith(project.id, { silent: true });
    const panel = screen.getByRole('region', { name: 'Film copy preview' });
    expect(panel).toHaveTextContent('Your music video stays unchanged');
    expect(panel).toHaveTextContent('Music starts0:06.50');
    expect(panel).toHaveTextContent('Running time1:30.00');
    expect(panel).toHaveTextContent('Credits included0:04.00');
    expect(panel).toHaveTextContent('Linked takes12');
    expect(panel).toHaveTextContent('2 source approvals');
    expect(panel).toHaveTextContent(report.warnings[0]);
    expect(createMusicVideoFilmCopy).not.toHaveBeenCalled();
    fireEvent.click(createButton());
    expect(createMusicVideoFilmCopy).toHaveBeenCalledWith(project.id, report.revision, { silent: true });
    expect(button('Creating Film…')).toBeDisabled();
    expect(button('Refresh preview')).toBeDisabled();
    await act(async () => copy.resolve({ filmId: 'film/1', title: report.title, created: true }));
    expect(screen.getByRole('link', { name: 'Open Film' })).toHaveAttribute('href', '/film/film%2F1');
    expect(screen.getByRole('status')).toHaveTextContent('Film created');
    expect(createMusicVideoFilmCopy).toHaveBeenCalledTimes(1);
  });

  it('shows the existing copy for this edit even when visiting again', async () => {
    previewMusicVideoFilmCopy.mockResolvedValue({ ...report, filmId: 'existing' });
    render(settings({ id: 'legacy' }));
    preview();
    expect(await screen.findByRole('link', { name: 'Open Film' })).toHaveAttribute('href', '/film/existing');
    expect(screen.getByRole('status')).toHaveTextContent('already has a Film copy');
    expect(screen.queryByRole('button', { name: 'Create Film copy' })).toBeNull();
    expect(createMusicVideoFilmCopy).not.toHaveBeenCalled();
  });

  it('limits the option to footage projects and blocks creation for pending changes or unmet prerequisites', async () => {
    const { rerender } = render(settings({ ...project, composition: { mode: 'blender' } }));
    expect(screen.queryByRole('button', { name: 'Create Film…' })).toBeNull();
    rerender(settings(project, true));
    expect(button('Create Film…')).toBeDisabled();
    rerender(settings());
    previewMusicVideoFilmCopy.mockResolvedValueOnce({ ...report, songStartSec: null, blockers: ['Link the song first.'] });
    preview();
    expect(await screen.findByRole('alert')).toHaveTextContent('Link the song first.');
    expect(screen.getByRole('region', { name: 'Film copy preview' })).toHaveTextContent('Music starts—');
    expect(createButton()).toBeDisabled();
    fireEvent.click(button('Refresh preview'));
    expect(await screen.findByRole('button', { name: 'Create Film copy' })).toBeEnabled();
    rerender(settings(project, true));
    expect(createButton()).toBeDisabled();
    rerender(settings({ ...project, updatedAt: 'v2' }));
    expect(createButton()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('This edit changed');
    expect(createMusicVideoFilmCopy).not.toHaveBeenCalled();
  });

  it('requires a fresh report after a server conflict and never retries a write by itself', async () => {
    createMusicVideoFilmCopy.mockRejectedValue(new Error('The project changed elsewhere.'));
    render(settings());
    preview();
    await screen.findByText(report.title);
    fireEvent.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('The project changed elsewhere.');
    expect(screen.queryByRole('button', { name: 'Create Film copy' })).toBeNull();
    previewMusicVideoFilmCopy.mockResolvedValueOnce({ ...report, revision: 'new', songStartSec: 0 });
    fireEvent.click(button('Refresh preview'));
    expect(await screen.findByText('0:00.00')).toBeInTheDocument();
    expect(createMusicVideoFilmCopy).toHaveBeenCalledTimes(1);
    expect(createButton()).toBeEnabled();
  });

  it('discards previews from the previous project and offers recovery after a failed read', async () => {
    const previous = Promise.withResolvers();
    previewMusicVideoFilmCopy.mockReturnValueOnce(previous.promise).mockRejectedValueOnce(new Error('Preview unavailable'));
    const { rerender } = render(settings());
    preview();
    rerender(settings({ id: 'other', composition: { mode: 'concat' } }));
    preview();
    await screen.findByRole('alert');
    await act(async () => previous.resolve({ ...report, filmId: 'wrong' }));
    expect(screen.queryByRole('link', { name: 'Open Film' })).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent('Preview unavailable');
    fireEvent.click(button('Refresh preview'));
    await screen.findByText(report.title);
    expect(previewMusicVideoFilmCopy).toHaveBeenLastCalledWith('other', { silent: true });
    expect(createMusicVideoFilmCopy).not.toHaveBeenCalled();
  });

  it('cannot apply an incomplete preview or mistake an interrupted response for success', async () => {
    previewMusicVideoFilmCopy.mockResolvedValueOnce({ ...report, revision: null });
    createMusicVideoFilmCopy.mockResolvedValueOnce(null);
    render(settings());
    preview();
    expect(await screen.findByRole('alert')).toHaveTextContent('Incomplete Film preview');
    expect(screen.queryByRole('button', { name: 'Create Film copy' })).toBeNull();
    fireEvent.click(button('Refresh preview'));
    await screen.findByText(report.title);
    fireEvent.click(createButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not confirm');
    previewMusicVideoFilmCopy.mockResolvedValueOnce({ ...report, filmId: 'created' });
    fireEvent.click(button('Refresh preview'));
    expect(await screen.findByRole('link', { name: 'Open Film' })).toHaveAttribute('href', '/film/created');
    expect(createMusicVideoFilmCopy).toHaveBeenCalledTimes(1);
  });
});

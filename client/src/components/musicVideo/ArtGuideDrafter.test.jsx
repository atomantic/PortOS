import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ProductionReviewPanel from './ProductionReviewPanel.jsx';
import { openDisclosure } from '../../test/openDisclosure.js';

const { proposeMusicVideoArtGuides, getSettings, getActiveProvider } = vi.hoisted(() => ({
  proposeMusicVideoArtGuides: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));
vi.mock('../../services/apiMusicVideo.js', async (importOriginal) => ({ ...await importOriginal(), proposeMusicVideoArtGuides }));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({ ...await importOriginal(), getSettings }));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({ ...await importOriginal(), getActiveProvider }));

const draft = { cast: '', environments: 'Old stage', visualLanguage: '', motionLanguage: '', storyboard: [] };
const project = (storySummary) => ({ id: 'example-project', scenes: [], lyricCues: [], storySummary, productionReview: { draft } });
const review = () => ({ readiness: null, busy: false, proof: { active: false }, approve: vi.fn(), save: vi.fn(async () => true) });

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  localStorage.removeItem('portos.defaultModel.browserPick');
  getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
});

describe('Drafting the art guides from the story', () => {
  it('asks for the story first', async () => {
    render(<ProductionReviewPanel project={project('')} review={review()} onOpenArtifact={vi.fn()} stage="art" />);
    await openDisclosure('Edit art direction and visual guide');
    expect(screen.getByRole('button', { name: 'Draft guides from my story' })).toBeDisabled();
  });

  it('shows the chip, sends the fixed selection, fills only the guide the director uses, and saves only on Save planning edits', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    proposeMusicVideoArtGuides.mockResolvedValue({ proposal: { cast: 'June at 8, 17 and 40', environments: 'A lake house' },
      sentPrompt: 'Story in your own words:\nJune grows up', promptAdditions: [{ id: 'story', label: 'Story in your own words', text: 'June grows up' }] });
    const r = review();
    render(<ProductionReviewPanel project={project('June grows up')} review={r} onOpenArtifact={vi.fn()} stage="art" />);
    await openDisclosure('Edit art direction and visual guide');
    fireEvent.click(screen.getByRole('button', { name: 'Draft guides from my story' }));
    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Draft guides' })); });
    expect(proposeMusicVideoArtGuides).toHaveBeenCalledWith('example-project', { providerId: 'llm', model: 'model-a', effort: 'high', preview: false }, { silent: true });
    expect(screen.getByRole('button', { name: '+ Story in your own words' })).toBeInTheDocument();
    expect(screen.getByLabelText('Environment guide').value).toBe('Old stage');

    fireEvent.click(screen.getAllByRole('button', { name: 'Use' })[0]);
    expect(screen.getByLabelText('Cast guide').value).toBe('June at 8, 17 and 40');
    expect(screen.getByLabelText('Environment guide').value).toBe('Old stage');
    expect(r.save).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save planning edits' })); });
    expect(r.save).toHaveBeenCalledWith(expect.objectContaining({ cast: 'June at 8, 17 and 40', environments: 'Old stage' }));
  });

  it('sends no provider in Auto mode', async () => {
    proposeMusicVideoArtGuides.mockResolvedValue({ proposal: { cast: 'June' }, sentPrompt: 'p', promptAdditions: [] });
    render(<ProductionReviewPanel project={project('June grows up')} review={review()} onOpenArtifact={vi.fn()} stage="art" />);
    await openDisclosure('Edit art direction and visual guide');
    fireEvent.click(screen.getByRole('button', { name: 'Draft guides from my story' }));
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Draft guides' })); });
    expect(proposeMusicVideoArtGuides).toHaveBeenCalledWith('example-project', { preview: false }, { silent: true });
  });
});

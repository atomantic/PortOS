import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  analyzeDigitalTwinTraits: vi.fn(() => Promise.resolve({}))
}));
vi.mock('../ui/Toast');

import PersonalityMap from './PersonalityMap';
import { analyzeDigitalTwinTraits } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';

const PROVIDERS = [
  { id: 'example-provider', name: 'Example Provider', type: 'api', enabled: true, defaultModel: 'example-model', models: [] }
];
const OLLAMA = [
  { id: 'ollama', name: 'Ollama', type: 'api', enabled: true, defaultModel: 'llama3.1:8b', models: ['llama3.1:8b', 'qwen3:4b'] }
];
const TRAITS = { bigFive: { O: 0.6, C: 0.5, E: 0.4, A: 0.7, N: 0.3 }, lastAnalyzed: '2026-01-01T00:00:00Z' };

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe('PersonalityMap provider picker', () => {
  it('labels the provider/model select so screen readers announce it', () => {
    render(<PersonalityMap traits={null} confidence={null} providers={PROVIDERS} />);
    const select = screen.getByRole('combobox', { name: 'AI Provider & Model' });
    expect(select).toHaveValue('example-provider');
  });

  it('Reanalyze uses the default provider when providers arrive after mount', async () => {
    const { rerender } = render(<PersonalityMap traits={TRAITS} confidence={null} providers={[]} />);
    rerender(<PersonalityMap traits={TRAITS} confidence={null} providers={PROVIDERS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show Details', expanded: false }));
    expect(screen.getByRole('button', { name: 'Hide Details', expanded: true })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'AI Provider & Model' })).toBeTruthy();
    fireEvent.click(screen.getByText('Reanalyze Traits'));
    await waitFor(() => expect(analyzeDigitalTwinTraits).toHaveBeenCalled());
    expect(analyzeDigitalTwinTraits).toHaveBeenCalledWith('example-provider', 'example-model', true, { silent: true });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('Analyze Traits (empty state) works after async provider load', async () => {
    const { rerender } = render(<PersonalityMap traits={null} confidence={null} providers={[]} />);
    rerender(<PersonalityMap traits={null} confidence={null} providers={PROVIDERS} />);
    fireEvent.click(screen.getByText('Analyze Traits'));
    await waitFor(() => expect(analyzeDigitalTwinTraits).toHaveBeenCalled());
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('keeps colon-containing model ids intact when picking a model', async () => {
    render(<PersonalityMap traits={null} confidence={null} providers={OLLAMA} />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Model' }), { target: { value: 'qwen3:4b' } });
    fireEvent.click(screen.getByText('Analyze Traits'));
    await waitFor(() => expect(analyzeDigitalTwinTraits).toHaveBeenCalled());
    expect(analyzeDigitalTwinTraits).toHaveBeenCalledWith('ollama', 'qwen3:4b', true, { silent: true });
  });
});

describe('PersonalityMap scores', () => {
  const shape = (container) => container.querySelector('svg path[fill-opacity]');

  it('shows a measured 0 as 0% in the radar and the bars', () => {
    const { container } = render(<PersonalityMap traits={{ bigFive: { ...TRAITS.bigFive, E: 0 } }} confidence={null} providers={PROVIDERS} />);
    expect(screen.getAllByText('0%')).toHaveLength(2);
    expect(screen.getByRole('meter', { name: 'Extraversion' })).toHaveAttribute('aria-valuenow', '0');
    // The Extraversion point sits in the center of the radar.
    expect(shape(container).getAttribute('d')).toMatch(/^M \S+ \S+ L \S+ \S+ L 100 100 L /);
  });

  it('shows no number and no shape for traits that were never measured', () => {
    const { container } = render(<PersonalityMap traits={{ bigFive: { O: 0.75 } }} confidence={null} providers={PROVIDERS} />);
    expect(screen.getAllByText(/%$/).map((el) => el.textContent)).toEqual(['75%', '75%']);
    expect(screen.getAllByText('Not measured')).toHaveLength(4);
    expect(screen.getAllByText('—')).toHaveLength(4);
    expect(screen.getByRole('meter', { name: 'Neuroticism' })).not.toHaveAttribute('aria-valuenow');
    expect(container.querySelectorAll('svg circle')).toHaveLength(1);
    expect(shape(container)).toBeNull();
  });
});

describe('PersonalityMap ranked values', () => {
  it('lists the values in order of priority, also when no Big Five score was found', () => {
    const valuesHierarchy = [{ value: 'Curiosity', priority: 2 }, { value: 'Honesty', priority: 1, description: 'Say what is true' }];
    render(<PersonalityMap traits={{ valuesHierarchy }} confidence={null} providers={PROVIDERS} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show Details' }));
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Honesty: Say what is true', 'Curiosity']);
  });
});

describe('PersonalityMap communication profile', () => {
  it('shows what is saved, also without a Big Five score, and nothing for a twin without a profile', () => {
    const communicationProfile = { formality: 4, preferredTone: 'warm', distinctiveMarkers: ['short sentences', 'no jargon'] };
    const { rerender } = render(<PersonalityMap traits={{ communicationProfile }} confidence={null} providers={PROVIDERS} />);
    const profile = screen.getByRole('region', { name: 'Communication profile' });
    expect(profile).toHaveTextContent('Formality4/10Preferred tonewarmDistinctive markersshort sentences, no jargon');
    rerender(<PersonalityMap traits={TRAITS} confidence={null} providers={PROVIDERS} />);
    expect(screen.queryByRole('region', { name: 'Communication profile' })).toBeNull();
  });
});

describe('PersonalityMap analysis note', () => {
  it.each([
    ['The documents say little about Neuroticism.', 'The documents say little about Neuroticism.'],
    [{ weak: ['N'] }, ''],
  ])('shows %s after a run as "%s"', async (analysisNotes, shown) => {
    analyzeDigitalTwinTraits.mockResolvedValueOnce({ traits: TRAITS, analysisNotes });
    render(<PersonalityMap traits={null} confidence={null} providers={PROVIDERS} />);
    fireEvent.click(screen.getByText('Analyze Traits'));
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(screen.getByRole('status').textContent).toBe(shown);
  });
});

describe('PersonalityMap context chip', () => {
  it.each([
    [true, 1],
    [false, 0],
  ])('truncated=%s renders %i chip(s) after an analysis', async (truncated, count) => {
    analyzeDigitalTwinTraits.mockResolvedValueOnce({
      traits: TRAITS,
      context: { truncated, chars: 32000, limit: 32000, documentsUsed: ['A.md'], documentsOmitted: truncated ? 1 : 0 }
    });
    render(<PersonalityMap traits={null} confidence={null} providers={PROVIDERS} />);
    expect(screen.queryByTestId('twin-context-chip')).toBeNull();
    fireEvent.click(screen.getByText('Analyze Traits'));
    await waitFor(() => expect(analyzeDigitalTwinTraits).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryAllByTestId('twin-context-chip')).toHaveLength(count));
  });
});

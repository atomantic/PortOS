import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinEnrichQuestion: vi.fn(async () => ({ questionId: 'q1', question: 'A question?', questionIndex: 0 })),
  submitDigitalTwinEnrichAnswer: vi.fn(),
  getDigitalTwinGaps: vi.fn(async () => ({ gaps: [{ dimension: 'neuroticism', confidence: 0.2, suggestedCategory: 'personality_assessments' }] })),
  getDigitalTwinEnrichProgress: vi.fn(async () => ({ categories: {} })),
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn(async () => ({ id: 'llm', name: 'Example LLM' })),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: vi.fn(async () => ({})) }));

import GapRecommendations from './GapRecommendations';
import NextActionBanner from './NextActionBanner';
import InterviewTab from './tabs/InterviewTab';

const gaps = [{ dimension: 'neuroticism', confidence: 0.2, evidenceCount: 1, requiredEvidence: 5, suggestedCategory: 'personality_assessments' }];
const Address = () => { const { pathname, search } = useLocation(); return <output>{pathname + search}</output>; };

describe('a gap card', () => {
  it('shows how many questions were answered', () => {
    render(<MemoryRouter><GapRecommendations gaps={gaps} /></MemoryRouter>);
    expect(screen.getByText('1 answer • 20% confidence')).toBeInTheDocument();
  });
});

describe('the buttons that name a gap', () => {
  it.each([
    ['Enrich Neuroticism', () => <GapRecommendations gaps={gaps} />],
    ['Start Enrichment Session', () => <GapRecommendations gaps={gaps} />],
    [/Full enrichment/, () => <NextActionBanner gaps={gaps} status={{}} traits={{ openness: 0.5 }} />],
    [/neuroticism/, () => <InterviewTab />],
  ])('%s opens Enrich with the trait of the gap', async (name, renderView) => {
    render(<MemoryRouter>{renderView()}<Address /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name }));
    expect(screen.getByText('/digital-twin/enrich?category=personality_assessments&dimension=neuroticism')).toBeInTheDocument();
  });
});

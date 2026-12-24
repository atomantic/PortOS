import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render as renderView, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getTasteReactions: vi.fn(async () => ({ reactions: [], sources: [] })),
  getTasteProfile: vi.fn(),
  getTasteNextQuestion: vi.fn(),
  getTasteSectionResponses: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../../services/socket', () => ({ default: { connected: false, on: vi.fn(), off: vi.fn() } }));
vi.mock('../../ui/Toast');
vi.mock('../ObservedTasteEvidence', () => ({ default: () => null }));
vi.mock('./TasteMemory', () => ({ default: () => null }));
vi.mock('../../cos/MarkdownOutput', () => ({ default: ({ content }) => <div>{content}</div> }));
vi.mock('../TwinProviderPicker.jsx', () => ({
  default: ({ providers }) => <div data-testid="provider-picker">{providers.map(p => p.name).join(',')}</div>,
}));

import TasteTab from './TasteTab';
import { getTasteProfile, getTasteNextQuestion, getTasteSectionResponses } from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';

const PROFILE = {
  completedCount: 0,
  totalSections: 1,
  sections: [{ id: 'movies', label: 'Movies', description: 'Films', status: 'in_progress', progress: { coreAnswered: 1, coreTotal: 3, percentage: 33 } }],
};
const API_PROVIDER = { id: 'p1', name: 'Example API', enabled: true, type: 'api', defaultModel: 'm1', models: ['m1'] };

beforeEach(() => {
  vi.clearAllMocks();
  getTasteProfile.mockResolvedValue(PROFILE);
  getTasteNextQuestion.mockResolvedValue(null);
  getProviders.mockResolvedValue({ providers: [API_PROVIDER] });
  getTasteSectionResponses.mockResolvedValue([{ questionText: 'Favorite film?', answer: 'Example Film' }]);
});

describe('TasteTab failed reads stay distinct from empty ones (#12783)', () => {
  it('shows a retryable error, not "0 responses", when the review read fails, and hides the actions that act on it', async () => {
    const user = userEvent.setup();
    getTasteSectionResponses.mockRejectedValueOnce(new Error('responses offline'));
    render(<TasteTab />);

    await user.click(await screen.findByRole('button', { name: /Review/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your responses — responses offline');
    expect(screen.queryByText(/responses recorded/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reset Section/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Generate Summary/ })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example Film')).toBeInTheDocument();
    expect(screen.getByText('1 responses recorded')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a retryable error instead of the "no API provider" banner when providers fail to load', async () => {
    const user = userEvent.setup();
    getProviders.mockRejectedValueOnce(new Error('providers offline'));
    render(<TasteTab />);

    await user.click(await screen.findByRole('button', { name: 'Movies' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load AI providers');
    expect(screen.queryByText(/No API-based provider configured/)).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: /Go Deeper/ });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/No API-based provider configured/)).not.toBeInTheDocument();
  });

  it('still explains a genuinely empty provider list with the banner', async () => {
    const user = userEvent.setup();
    getProviders.mockResolvedValue({ providers: [] });
    render(<TasteTab />);

    await user.click(await screen.findByRole('button', { name: 'Movies' }));
    expect(await screen.findByText(/No API-based provider configured/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('TasteTab profile and next-question failures are errors, not empty or complete states', () => {
  it('shows a retryable error instead of "0/N sections complete" when the profile read fails', async () => {
    const user = userEvent.setup();
    getTasteProfile.mockRejectedValueOnce(new Error('profile offline'));
    render(<TasteTab />);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load your taste profile — profile offline');
    expect(screen.queryByText(/sections complete/)).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/0\/1 sections complete/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a retryable error instead of the green "complete" banner when the next question read fails', async () => {
    const user = userEvent.setup();
    getTasteNextQuestion.mockRejectedValueOnce(new Error('question offline'));
    render(<TasteTab />);

    await user.click(await screen.findByRole('button', { name: 'Movies' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load the next question — question offline');
    expect(screen.queryByText(/All questions for this section are complete/)).not.toBeInTheDocument();

    await user.click(within(alert).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(getTasteNextQuestion).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
});

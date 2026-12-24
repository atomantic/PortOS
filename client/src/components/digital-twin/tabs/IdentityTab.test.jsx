import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

vi.mock('../../../services/apiGoals.js', () => ({
  getIdentityStatus: vi.fn(),
  getChronotype: vi.fn(),
  getLongevity: vi.fn(),
  getGoals: vi.fn(),
  getCrossInsights: vi.fn(),
  deriveChronotype: vi.fn(),
  updateChronotypeSchedule: vi.fn(),
  deriveLongevity: vi.fn(),
}));
vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getTasteProfile: vi.fn(),
}));
vi.mock('../../ui/Toast');

import {
  getIdentityStatus,
  getChronotype,
  getLongevity,
  getGoals,
  getCrossInsights,
  updateChronotypeSchedule,
  deriveChronotype,
  deriveLongevity,
} from '../../../services/apiGoals.js';
import toast from '../../ui/Toast';
import { getTasteProfile } from '../../../services/apiDigitalTwin.js';
import IdentityTab from './IdentityTab';
import { pressControl } from '../../../test/pressControl.js';

// What the server returns with nothing set up: the first read creates both records.
const EMPTY_CHRONOTYPE = {
  type: 'intermediate', confidence: 0, geneticMarkers: {}, caffeineMarkers: {},
  behavioralData: {}, recommendations: {}, derivedAt: '2026-01-01T00:00:00.000Z',
};
const EMPTY_LONGEVITY = { longevityMarkers: {}, cardiovascularMarkers: {}, derivedAt: '2026-01-01T00:00:00.000Z' };

const renderTab = () => render(<MemoryRouter><IdentityTab /></MemoryRouter>);

describe('IdentityTab load failures', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getIdentityStatus.mockResolvedValue({ sections: { genome: { status: 'active' }, goals: { status: 'active' } } });
    getChronotype.mockResolvedValue(EMPTY_CHRONOTYPE);
    getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
    getTasteProfile.mockResolvedValue(null);
    getGoals.mockResolvedValue({ goals: [] });
    getCrossInsights.mockResolvedValue(null);
  });

  it('reports failed reads with Retry instead of "0/5 sections active" and setup prompts', async () => {
    getIdentityStatus.mockRejectedValueOnce(new Error('offline'));
    getGoals.mockRejectedValueOnce(new Error('offline'));
    renderTab();

    expect(await screen.findByRole('alert')).toHaveTextContent(/Could not load identity status, goals/);
    expect(screen.queryByText(/sections active/)).toBeNull();
    expect(screen.queryByText(/No goals set yet/)).toBeNull();
    expect(screen.getByText('Could not load goals.')).toBeInTheDocument();
    expect(getIdentityStatus).toHaveBeenCalledWith({ silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('2/5 sections active')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByText(/No goals set yet/)).toBeInTheDocument();
  });

  it('keeps the setup copy when every read succeeds with nothing set up', async () => {
    renderTab();
    expect(await screen.findByText(/Complete the taste questionnaire/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('IdentityTab update from genome', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getIdentityStatus.mockResolvedValue({ sections: { genome: { status: 'active' } } });
    getChronotype.mockResolvedValue(EMPTY_CHRONOTYPE);
    getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
    getTasteProfile.mockResolvedValue(null);
    getGoals.mockResolvedValue({ goals: [] });
    getCrossInsights.mockResolvedValue(null);
    deriveChronotype.mockResolvedValue({});
    deriveLongevity.mockResolvedValue({});
  });

  it('offers it on both cards over existing records, and shows the markers it brings in', async () => {
    renderTab();
    const [chronoButton, longevityButton] = await screen.findAllByRole('button', { name: 'Update from genome' });
    expect(screen.getAllByText('Your genome is not used here yet.')).toHaveLength(2);

    getChronotype.mockResolvedValue({
      ...EMPTY_CHRONOTYPE, geneticMarkers: { clock: { signal: 1, status: 'concern' } },
    });
    fireEvent.click(chronoButton);

    expect(await screen.findByText('clock: concern')).toBeInTheDocument();
    expect(deriveChronotype).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText('Your genome is not used here yet.')).toHaveLength(1);
    fireEvent.click(longevityButton);
    await waitFor(() => expect(deriveLongevity).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toast.success.mock.calls).toEqual([['Chronotype updated'], ['Longevity updated']]));
  });

  it('announces no update that failed', async () => {
    deriveChronotype.mockRejectedValue(new Error('offline'));
    renderTab();
    const [button] = await screen.findAllByRole('button', { name: 'Update from genome' });
    fireEvent.click(button);
    await waitFor(() => expect(getIdentityStatus).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('is not offered without a genome', async () => {
    getIdentityStatus.mockResolvedValue({ sections: { genome: { status: 'unavailable' } } });
    renderTab();
    expect(await screen.findByText(/Complete the taste questionnaire/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Update from genome' })).toBeNull();
    expect(screen.queryByText('Your genome is not used here yet.')).toBeNull();
  });
});

describe('IdentityTab aesthetic taste sections', () => {
  // The shape getTasteProfile returns (server/services/taste-questionnaire.js).
  const section = (id, label, status, coreAnswered) => ({
    id, label, status, description: '', icon: 'Film', color: 'red', summary: null,
    progress: { coreAnswered, coreTotal: 3, followUpsAnswered: 0, percentage: Math.round((coreAnswered / 3) * 100) },
  });

  it('shows each section by name with its state and count', async () => {
    vi.clearAllMocks();
    getIdentityStatus.mockResolvedValue({ sections: {} });
    getChronotype.mockResolvedValue(EMPTY_CHRONOTYPE);
    getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
    getGoals.mockResolvedValue({ goals: [] });
    getCrossInsights.mockResolvedValue(null);
    getTasteProfile.mockResolvedValue({
      sections: [
        section('movies', 'Movies & Film', 'completed', 3),
        section('visual_art', 'Visual Art', 'in_progress', 1),
        section('food', 'Food & Dining', 'pending', 0),
      ],
      completedCount: 1, totalSections: 3, overallPercentage: 33, profileSummary: null, lastSessionAt: null,
    });
    renderTab();

    const dotOf = (title) => screen.getByTitle(title).firstChild;
    expect(await screen.findByText('Movies & Film')).toBeInTheDocument();
    expect(screen.getByTitle('Movies & Film: 3/3').querySelector('svg')).toHaveClass('text-port-success');
    expect(screen.getByTitle('Movies & Film: 3/3')).toHaveTextContent('Completed');
    expect(screen.getByTitle('Visual Art: 1/3')).toHaveTextContent('In progress');
    expect(dotOf('Visual Art: 1/3')).toHaveClass('bg-port-warning');
    expect(dotOf('Food & Dining: 0/3')).toHaveClass('bg-port-text-muted');
  });
});

describe('IdentityTab chronotype sleep schedule', () => {
  const CHRONOTYPE = {
    type: 'Intermediate', confidence: 0.3, geneticMarkers: {}, caffeineMarkers: {},
    behavioralData: { preferredWakeTime: '07:00', preferredSleepTime: '23:00' }, recommendations: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getIdentityStatus.mockResolvedValue({ sections: {} });
    getChronotype.mockResolvedValue(CHRONOTYPE);
    getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
    getTasteProfile.mockResolvedValue(null);
    getGoals.mockResolvedValue({ goals: [] });
    getCrossInsights.mockResolvedValue(null);
  });

  const editSchedule = async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit sleep schedule' }));
    expect(screen.getByLabelText('Usual wake time')).toHaveValue('07:00');
    fireEvent.change(screen.getByLabelText('Usual wake time'), { target: { value: '05:30' } });
    fireEvent.change(screen.getByLabelText('Usual sleep time'), { target: { value: '21:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  };

  it('saves the usual wake and sleep times and shows the re-derived chronotype', async () => {
    getIdentityStatus.mockResolvedValueOnce({ sections: { genome: { status: 'active' }, chronotype: { status: 'pending' } } });
    getIdentityStatus.mockResolvedValue({ sections: { genome: { status: 'active' }, chronotype: { status: 'active' } } });
    const saved = {
      ...CHRONOTYPE, type: 'Definite Morning',
      behavioralData: { preferredWakeTime: '05:30', preferredSleepTime: '21:30' },
    };
    updateChronotypeSchedule.mockResolvedValue(saved);
    getChronotype.mockResolvedValue(saved);
    renderTab();
    const card = (await screen.findByRole('heading', { name: 'Chronotype' })).closest('.justify-between');
    expect(within(card).getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('1/5 sections active')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit sleep schedule' }));
    fireEvent.change(screen.getByLabelText('Usual wake time'), { target: { value: '05:30' } });
    fireEvent.change(screen.getByLabelText('Usual sleep time'), { target: { value: '21:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateChronotypeSchedule).toHaveBeenCalledWith(
      { preferredWakeTime: '05:30', preferredSleepTime: '21:30' }, { silent: true },
    ));
    expect(await screen.findByText('Definite Morning')).toBeInTheDocument();
    expect(screen.getByText('Usual schedule: wake 05:30 · sleep 21:30')).toBeInTheDocument();
    expect(screen.queryByLabelText('Usual wake time')).toBeNull();
    expect(within(card).getByText('Active')).toBeInTheDocument();
    expect(screen.getByText('2/5 sections active')).toBeInTheDocument();
  });

  it('keeps the typed times and shows the server message when the save is refused', async () => {
    updateChronotypeSchedule.mockRejectedValue(new Error('Validation failed: preferredWakeTime: Must be HH:MM format'));
    await editSchedule();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Validation failed: preferredWakeTime: Must be HH:MM format'));
    expect(screen.getByLabelText('Usual wake time')).toHaveValue('05:30');
    expect(screen.getByLabelText('Usual sleep time')).toHaveValue('21:30');
    expect(screen.getByText('Intermediate')).toBeInTheDocument();
  });

  it('cancels without saving', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit sleep schedule' }));
    fireEvent.change(screen.getByLabelText('Usual wake time'), { target: { value: '05:30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(updateChronotypeSchedule).not.toHaveBeenCalled();
    expect(screen.getByText('Usual schedule: wake 07:00 · sleep 23:00')).toBeInTheDocument();
  });
});

describe('IdentityTab chronotype sleep schedule clear', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getIdentityStatus.mockResolvedValue({ sections: {} });
    getChronotype.mockResolvedValue({
      type: 'Intermediate', confidence: 0.3, geneticMarkers: {}, caffeineMarkers: {},
      behavioralData: { preferredWakeTime: '07:00', preferredSleepTime: '23:00' }, recommendations: {},
    });
    getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
    getTasteProfile.mockResolvedValue(null);
    getGoals.mockResolvedValue({ goals: [] });
    getCrossInsights.mockResolvedValue(null);
  });

  it('sends an emptied time as null and shows it cleared', async () => {
    const cleared = {
      type: 'Intermediate', confidence: 0.3, geneticMarkers: {}, caffeineMarkers: {},
      behavioralData: { preferredSleepTime: '23:00' }, recommendations: {},
    };
    updateChronotypeSchedule.mockResolvedValue(cleared);
    getChronotype.mockResolvedValue(cleared);
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit sleep schedule' }));
    fireEvent.change(screen.getByLabelText('Usual wake time'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateChronotypeSchedule).toHaveBeenCalledWith(
      { preferredWakeTime: null, preferredSleepTime: '23:00' }, { silent: true },
    ));
    expect(await screen.findByText('Usual schedule: wake — · sleep 23:00')).toBeInTheDocument();
  });

  it('clears both times with no genome markers and drops the Chronotype badge from Active', async () => {
    const cleared = {
      type: 'intermediate', confidence: 0, geneticMarkers: {}, caffeineMarkers: {},
      behavioralData: {}, recommendations: {},
    };
    getIdentityStatus.mockResolvedValueOnce({ sections: { chronotype: { status: 'active' } } });
    getIdentityStatus.mockResolvedValue({ sections: { chronotype: { status: 'pending' } } });
    updateChronotypeSchedule.mockResolvedValue(cleared);
    getChronotype.mockResolvedValueOnce({
      type: 'Intermediate', confidence: 0.3, geneticMarkers: {}, caffeineMarkers: {},
      behavioralData: { preferredWakeTime: '07:00', preferredSleepTime: '23:00' }, recommendations: {},
    });
    getChronotype.mockResolvedValue(cleared);
    renderTab();
    const card = (await screen.findByRole('heading', { name: 'Chronotype' })).closest('.justify-between');
    expect(within(card).getByText('Active')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit sleep schedule' }));
    fireEvent.change(screen.getByLabelText('Usual wake time'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Usual sleep time'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateChronotypeSchedule).toHaveBeenCalledWith(
      { preferredWakeTime: null, preferredSleepTime: null }, { silent: true },
    ));
    expect(await screen.findByText('No usual wake or sleep time set')).toBeInTheDocument();
    expect(within(card).getByText('Pending')).toBeInTheDocument();
    expect(within(card).queryByText('Active')).toBeNull();
    expect(screen.getByText('0/5 sections active')).toBeInTheDocument();
  });
});

it('moves keyboard focus into the sleep schedule and back to its button', async () => {
  getIdentityStatus.mockResolvedValue({ sections: {} });
  getChronotype.mockResolvedValue(EMPTY_CHRONOTYPE);
  getLongevity.mockResolvedValue(EMPTY_LONGEVITY);
  getGoals.mockResolvedValue({ goals: [] });
  const user = userEvent.setup();
  renderTab();
  await pressControl(user, await screen.findByRole('button', { name: 'Set sleep schedule' }));
  expect(screen.getByLabelText(/Usual wake time/)).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByRole('button', { name: 'Set sleep schedule' })).toHaveFocus();

  await user.keyboard('{Enter}');
  updateChronotypeSchedule.mockRejectedValueOnce(new Error('offline'));
  await pressControl(user, screen.getByRole('button', { name: 'Save' }));
  expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus();
  const saved = { ...EMPTY_CHRONOTYPE, behavioralData: { preferredWakeTime: '07:00' } };
  updateChronotypeSchedule.mockResolvedValueOnce(saved);
  getChronotype.mockResolvedValueOnce(saved);
  await user.keyboard('{Enter}');
  expect(screen.getByRole('button', { name: 'Edit sleep schedule' })).toHaveFocus();
});

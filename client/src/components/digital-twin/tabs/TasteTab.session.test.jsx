import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render as renderView, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getTasteReactions: vi.fn(async () => ({ reactions: [], sources: [] })),
  getTasteProfile: vi.fn(),
  getTasteNextQuestion: vi.fn(),
  skipTasteFollowUp: vi.fn(),
  getPersonalizedTasteQuestion: vi.fn(),
  submitTasteAnswer: vi.fn(),
  getTasteSectionResponses: vi.fn(),
  generateTasteSummary: vi.fn(),
  resetTasteSection: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn() }));
vi.mock('../../../services/socket', () => ({ default: { connected: false, on: vi.fn(), off: vi.fn() } }));
vi.mock('../../ui/Toast');
vi.mock('../ObservedTasteEvidence', () => ({ default: () => null }));
vi.mock('./TasteMemory', () => ({ default: () => null }));
vi.mock('../../cos/MarkdownOutput', () => ({ default: ({ content }) => <div>{content}</div> }));
vi.mock('../TwinProviderPicker.jsx', () => ({ default: () => null }));

import {
  generateTasteSummary,
  getPersonalizedTasteQuestion,
  getTasteNextQuestion,
  getTasteProfile,
  getTasteSectionResponses,
  resetTasteSection,
  skipTasteFollowUp,
  submitTasteAnswer,
} from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';
import toast from '../../ui/Toast';
import TasteTab from './TasteTab';
import { pressControl } from '../../../test/pressControl.js';

const PROVIDER = { id: 'test-api', type: 'api', enabled: true, defaultModel: 'test-model' };
const MOVIE = { questionId: 'movies-fu-visual', text: 'Favorite film framing?', isFollowUp: true };
const MOVIE_CORE = { questionId: 'movies-core-2', text: 'Which genres do you avoid?' };
const MUSIC = { questionId: 'music-question', text: 'Favorite album?' };

beforeEach(() => {
  vi.resetAllMocks();
  getTasteProfile.mockResolvedValue({
    completedCount: 1,
    totalSections: 2,
    sections: [
      { id: 'movies', label: 'Movies', progress: { coreAnswered: 1 }, summary: 'Example summary' },
      { id: 'music', label: 'Music' },
    ],
  });
  getProviders.mockResolvedValue({ providers: [PROVIDER] });
  getTasteNextQuestion.mockResolvedValue(null);
  getTasteSectionResponses.mockResolvedValue([{ questionText: MOVIE.text, answer: 'Example film' }]);
  submitTasteAnswer.mockResolvedValue({ nextQuestion: null });
});

async function openMovies(user) {
  await user.click(await screen.findByRole('button', { name: 'Movies' }));
}

async function switchToMusic(user) {
  await user.click(screen.getByRole('button', { name: 'Back to sections' }));
  await user.click(screen.getByRole('button', { name: /Music/ }));
  await screen.findByRole('heading', { name: MUSIC.text });
}

describe('TasteTab session transitions', () => {
  it.each(['resolve', 'reject'])('ignores a late first question when the earlier request ends in %s', async (outcome) => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers();
    getTasteNextQuestion.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(MUSIC);
    render(<TasteTab />);

    await openMovies(user);
    await switchToMusic(user);
    await user.type(screen.getByRole('textbox', { name: 'Your answer' }), 'Example album');
    await act(async () => {
      if (outcome === 'resolve') pending.resolve(MOVIE);
      else pending.reject(new Error('old request failed'));
    });

    expect(screen.queryByRole('heading', { name: MOVIE.text })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    expect(submitTasteAnswer).toHaveBeenCalledWith('music', MUSIC.questionId, 'Example album', {});
  });

  it.each([MOVIE_CORE, null])('advances from the rendered Skip action to %j', async (nextQuestion) => {
    const user = userEvent.setup();
    getTasteNextQuestion.mockResolvedValueOnce(MOVIE);
    skipTasteFollowUp.mockResolvedValueOnce({ nextQuestion });
    render(<TasteTab />);

    await openMovies(user);
    await user.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'My draft');
    await user.click(screen.getByRole('button', { name: 'Skip' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    expect(skipTasteFollowUp).toHaveBeenCalledExactlyOnceWith('movies', MOVIE.questionId, { silent: true });
    expect(getTasteNextQuestion).toHaveBeenCalledTimes(1);
    expect(submitTasteAnswer).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: MOVIE.text })).not.toBeInTheDocument();
    if (nextQuestion) {
      expect(await screen.findByRole('heading', { name: nextQuestion.text })).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('');
      expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveAccessibleDescription(nextQuestion.text);
      expect(screen.getByRole('button', { name: 'Skip' })).toBeDisabled();
    } else {
      expect(await screen.findByText('All questions for this section are complete.')).toBeInTheDocument();
    }
  });

  it('reports a Skip failure and preserves the question and draft for retry', async () => {
    const user = userEvent.setup();
    getTasteNextQuestion.mockResolvedValueOnce(MOVIE);
    skipTasteFollowUp.mockRejectedValueOnce(new Error('network unavailable'));
    render(<TasteTab />);

    await openMovies(user);
    const draft = await screen.findByRole('textbox', { name: 'Your answer' });
    await user.type(draft, 'My draft');
    await user.click(screen.getByRole('button', { name: 'Skip' }));
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    expect(toast.error).toHaveBeenCalledWith('Failed to skip question: network unavailable');
    expect(screen.getByRole('heading', { name: MOVIE.text })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('My draft');
    expect(screen.getByRole('button', { name: 'Skip' })).toBeEnabled();
  });

  it('discards a late Skip result after switching sections', async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers();
    getTasteNextQuestion.mockResolvedValueOnce(MOVIE).mockResolvedValueOnce(MUSIC);
    skipTasteFollowUp.mockReturnValueOnce(pending.promise);
    render(<TasteTab />);

    await openMovies(user);
    await user.click(await screen.findByRole('button', { name: 'Skip' }));
    await switchToMusic(user);
    await act(async () => pending.resolve({ nextQuestion: null }));

    expect(screen.getByRole('heading', { name: MUSIC.text })).toBeInTheDocument();
  });

  it.each([6000, 4000])('shows source usage for a personalized question with %i characters sent', async (sentChars) => {
    const user = userEvent.setup();
    const identityContextUsed = [{ name: 'BOOKS.md', chars: 6000, sentChars }];
    const question = { ...MOVIE, isPersonalized: true, identityContextUsed };
    getPersonalizedTasteQuestion.mockResolvedValue({ question });
    render(<TasteTab />);

    await openMovies(user);
    await user.click(await screen.findByRole('button', { name: 'Go Deeper' }));
    expect(await screen.findByRole('list', { name: 'Context sources' })).toHaveTextContent('BOOKS.md');
    if (sentChars < 6000) {
      expect(screen.getByTestId('twin-context-chip')).toHaveTextContent('context shortened');
    } else {
      expect(screen.queryByTestId('twin-context-chip')).not.toBeInTheDocument();
    }
  });

  it('discards a late personalized question after switching sections', async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers();
    getTasteNextQuestion.mockResolvedValueOnce(null).mockResolvedValueOnce(MUSIC);
    getPersonalizedTasteQuestion.mockReturnValueOnce(pending.promise);
    render(<TasteTab />);

    await openMovies(user);
    await user.click(await screen.findByRole('button', { name: 'Go Deeper' }));
    await switchToMusic(user);
    await act(async () => pending.resolve({ question: { ...MOVIE, isPersonalized: true } }));

    expect(screen.getByRole('heading', { name: MUSIC.text })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: MOVIE.text })).not.toBeInTheDocument();
  });

  it('drops the next question from a save that completes in another section', async () => {
    const user = userEvent.setup();
    const pending = Promise.withResolvers();
    submitTasteAnswer.mockReturnValueOnce(pending.promise);
    getTasteNextQuestion.mockResolvedValueOnce(MOVIE).mockResolvedValueOnce(MUSIC);
    render(<TasteTab />);

    await openMovies(user);
    await user.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'Example film');
    await user.click(screen.getByRole('button', { name: 'Submit' }));
    await switchToMusic(user);
    await act(async () => pending.resolve({ nextQuestion: { ...MOVIE, text: 'Another film?' } }));

    expect(screen.getByRole('heading', { name: MUSIC.text })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Another film?' })).not.toBeInTheDocument();
  });

  it('announces summary expansion and gates review summary generation on an API provider', async () => {
    const user = userEvent.setup();
    getProviders.mockResolvedValue({ providers: [] });
    render(<TasteTab />);

    const summary = await screen.findByRole('button', { name: 'Summary of Movies' });
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    await user.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: 'Review Movies' }));
    const generate = await screen.findByRole('button', { name: 'Regenerate Summary' });
    expect(generate).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Open Models → Providers' })).toHaveAttribute('href', '/ai');
    await user.click(generate);
    expect(generateTasteSummary).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Reset Section' }));
    await user.click(screen.getByRole('button', { name: 'Back to sections' }));
    expect(screen.getByRole('button', { name: 'Summary of Movies' })).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: 'Review Movies' }));
    await screen.findByText('Example film');
    expect(screen.queryByText(/This cannot be undone/)).not.toBeInTheDocument();
  });
});

describe('TasteTab keyboard focus', () => {
  const button = (name) => screen.findByRole('button', { name });

  it('goes into a section, to its end after the last Skip, through a review and back to the card', async () => {
    const user = userEvent.setup();
    getTasteNextQuestion.mockResolvedValueOnce(MOVIE);
    skipTasteFollowUp.mockResolvedValueOnce({ nextQuestion: null });
    render(<TasteTab />);
    await pressControl(user, await button('Movies'));
    expect(await screen.findByRole('textbox', { name: 'Your answer' })).toHaveFocus();
    await pressControl(user, await button('Skip'));
    expect(await screen.findByText(/All questions for this section are complete/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Movies' })).toHaveFocus();

    await pressControl(user, await button('Review Responses'));
    expect(screen.getByRole('group', { name: /Movies — Responses/ })).toHaveFocus();
    await pressControl(user, await button('Back to sections'));
    expect(await button('Review Responses')).toHaveFocus();
    await pressControl(user, await button('Back to sections'));
    expect(await button('Movies')).toHaveFocus();
  });

  it('returns from a review to its Review button, and after a reset to the card', async () => {
    const user = userEvent.setup();
    render(<TasteTab />);
    await pressControl(user, await button(/^Review/));
    await pressControl(user, await button('Back to sections'));
    expect(await button(/^Review/)).toHaveFocus();

    await user.keyboard('{Enter}');
    await pressControl(user, await button('Reset Section'));
    resetTasteSection.mockResolvedValue({});
    getTasteProfile.mockResolvedValue({ completedCount: 0, totalSections: 1, sections: [{ id: 'movies', label: 'Movies' }] });
    await pressControl(user, screen.getAllByRole('button', { name: 'Reset Section' }).at(-1));
    expect(await button('Movies')).toHaveFocus();
  });

  it('leaves focus alone after a mouse click', async () => {
    const user = userEvent.setup();
    render(<TasteTab />);
    await openMovies(user);
    expect(await screen.findByRole('group', { name: 'Movies' })).not.toHaveFocus();
  });
});

it('asks before Back or Skip drops a typed answer', async () => {
  const user = userEvent.setup();
  getTasteNextQuestion.mockResolvedValueOnce(MOVIE);
  render(<TasteTab />);
  await openMovies(user);
  await user.type(await screen.findByRole('textbox', { name: 'Your answer' }), 'Wide and still');
  for (const name of ['Back to sections', 'Skip']) {
    await user.click(screen.getByRole('button', { name }));
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveValue('Wide and still');
  }
  expect(skipTasteFollowUp).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: 'Back to sections' }));
  await user.click(await screen.findByRole('button', { name: 'Discard' }));
  expect(await screen.findByRole('button', { name: 'Movies' })).toBeInTheDocument();
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getTasteReactions: vi.fn(async () => ({ reactions: [], sources: [] })),
  getTasteNextQuestion: vi.fn(),
  getTasteProfile: vi.fn(),
  getTasteSectionResponses: vi.fn(),
  submitTasteAnswer: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn(async () => ({ providers: [] })) }));
vi.mock('../../../services/socket', () => ({ default: { connected: false, on: vi.fn(), off: vi.fn() } }));
vi.mock('../../ui/Toast');
vi.mock('../ObservedTasteEvidence', () => ({ default: () => null }));
vi.mock('./TasteMemory', () => ({ default: () => null }));
vi.mock('../../cos/MarkdownOutput', () => ({ default: ({ content }) => <div>{content}</div> }));
vi.mock('../TwinProviderPicker.jsx', () => ({ default: () => null }));

import TasteTab from './TasteTab';
import { getTasteNextQuestion, getTasteProfile, getTasteSectionResponses, submitTasteAnswer } from '../../../services/apiDigitalTwin.js';

const profile = (summaryOutdated) => ({
  completedCount: 1,
  totalSections: 1,
  sections: [{
    id: 'movies', label: 'Movies', description: 'Films', status: 'completed',
    progress: { coreAnswered: 2, coreTotal: 2, percentage: 100 }, summary: 'Example summary', summaryOutdated,
  }],
});
const NOTE = /answers changed after this summary/;

async function openEditor(user) {
  render(<TasteTab />, { wrapper: MemoryRouter });
  await user.click(await screen.findByRole('button', { name: /Review/ }));
  const [edit] = await screen.findAllByRole('button', { name: 'Edit' });
  edit.focus();
  await user.keyboard('{Enter}');
  const editor = screen.getByRole('textbox', { name: 'Favorite film?' });
  expect(editor).toHaveFocus();
  await user.clear(editor);
  await user.type(editor, 'Example Film Two');
  return editor;
}

beforeEach(() => {
  vi.clearAllMocks();
  getTasteProfile.mockResolvedValue(profile(false));
  getTasteSectionResponses.mockResolvedValue([
    { questionId: 'movies-core-1', questionText: 'Favorite film?', answer: 'Example Film' },
    { questionId: 'movies-core-2', questionText: 'Favorite pace?', answer: 'Slow' },
  ]);
});

describe('TasteTab answer editing', () => {
  it('saves one answer, marks the summary as older and returns the keyboard to Edit', async () => {
    submitTasteAnswer.mockImplementation(async () => {
      getTasteProfile.mockResolvedValue(profile(true));
      return {};
    });
    const user = userEvent.setup();
    await openEditor(user);
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
    await user.tab();
    await user.keyboard('{Enter}');

    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    expect(submitTasteAnswer).toHaveBeenCalledWith('movies', 'movies-core-1', 'Example Film Two', {}, { silent: true });
    expect(screen.getByText('Example Film Two')).toBeInTheDocument();
    expect(screen.getByText('Slow')).toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Edit' })[0]).toHaveFocus());
  });

  it('keeps the typed text and shows the server message when the save fails', async () => {
    submitTasteAnswer.mockRejectedValue(new Error('Example server message'));
    const user = userEvent.setup();
    const editor = await openEditor(user);
    await user.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Example server message');
    expect(editor).toHaveValue('Example Film Two');

    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Example Film')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Edit' })[0]).toHaveFocus();
  });

  it('asks before Back to sections or a link drops a changed answer, and not after Cancel', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/digital-twin/taste']}>
        <Link to="/other">Leave</Link>
        <Routes>
          <Route path="/digital-twin/taste" element={<TasteTab />} />
          <Route path="/other" element={<p>Other page</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const back = () => screen.getByRole('button', { name: 'Back to sections' });
    const link = () => screen.getByRole('link', { name: 'Leave' });
    const edit = async () => {
      await user.click(await screen.findByRole('button', { name: /Review/ }));
      await user.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
      return screen.getByRole('textbox', { name: 'Favorite film?' });
    };

    await edit();
    await user.click(back());
    let editor = await edit();
    await user.type(editor, ' Two');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(back());

    editor = await edit();
    await user.type(editor, ' Two');
    for (const control of [back, link]) {
      await user.click(control());
      await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
      expect(editor).toHaveValue('Example Film Two');
    }
    await user.click(back());
    await user.click(await screen.findByRole('button', { name: 'Discard' }));

    await user.type(await edit(), ' Two');
    await user.click(link());
    await user.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(await screen.findByText('Other page')).toBeInTheDocument();
    expect(submitTasteAnswer).not.toHaveBeenCalled();
  });

  it('goes back to the follow-up question that a corrected answer opened', async () => {
    getTasteNextQuestion.mockResolvedValue(null);
    submitTasteAnswer.mockResolvedValue({ nextQuestion: { questionId: 'movies-follow-1', text: 'Why that film?', isFollowUp: true } });
    const user = userEvent.setup();
    render(<TasteTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByRole('button', { name: /^Movies/ }));
    await user.click(await screen.findByRole('button', { name: 'Review Responses' }));
    await user.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
    await user.type(screen.getByRole('textbox', { name: 'Favorite film?' }), ' Two');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await user.click(await screen.findByRole('button', { name: /Back/ }));
    expect(await screen.findByText('Why that film?')).toBeInTheDocument();
    expect(screen.queryByText(/All questions for this section are complete/)).toBeNull();
  });
});

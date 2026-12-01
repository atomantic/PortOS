import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useParams } from '../lib/router/index.js';
import { getAskConversation, listAskConversations, streamAskTurn } from '../services/apiAsk.js';
import { getProviders } from '../services/apiProviders.js';
import Ask from './Ask.jsx';

vi.mock('../services/apiAsk.js', () => ({
  listAskConversations: vi.fn(),
  getAskConversation: vi.fn(),
  deleteAskConversation: vi.fn(),
  promoteAskTurn: vi.fn(),
  promoteAskConversation: vi.fn(),
  streamAskTurn: vi.fn(),
  stopAskTurn: vi.fn(),
}));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({ ...(await importOriginal()), getProviders: vi.fn() }));
vi.mock('../services/apiGoals.js', () => ({ getGoals: vi.fn(async () => ({ goals: [] })) }));

const id = 'ask_123456789_abcdef01';
function Destination() {
  const { recordType, recordId } = useParams();
  return <h1>{recordType}: {recordId}</h1>;
}

function showAsk(path = '/ask') {
  const router = createMemoryRouter([
    { path: '/ask/:conversationId?', element: <Ask /> },
    { path: '/brain/memory/:recordType/:recordId', element: <Destination /> },
  ], { initialEntries: [path] });
  return render(<RouterProvider router={router} />);
}

describe('Ask', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    listAskConversations.mockResolvedValue({ conversations: [] });
    streamAskTurn.mockResolvedValue();
  });

  it('formats assistant Markdown, keeps the question literal and copies the source text', async () => {
    const answer = '## Example heading\n\n**Bold answer**\n\n- First item\n\n```js\nconst answer = 42;\n```\n\n![Remote image](https://example.com/private-reference)';
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [
        { id: 'question', role: 'user', content: '**Literal question**' },
        { id: 'answer', role: 'assistant', content: answer },
      ] },
    });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();

    expect(await screen.findByRole('heading', { name: 'Example heading' })).toBeInTheDocument();
    expect(screen.getByText('Bold answer').tagName).toBe('STRONG');
    expect(screen.getByRole('listitem')).toHaveTextContent('First item');
    expect(screen.getByText('const answer = 42;').tagName).toBe('CODE');
    expect(screen.getByText('**Literal question**')).toBeInTheDocument();
    expect(screen.queryByRole('img')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await navigator.clipboard.readText()).toBe(answer);
  });

  it('switches mode, filters conversation titles and sends selected scope with local date bounds', async () => {
    getProviders.mockResolvedValue({ providers: [
      { id: 'text-api', name: 'Text API', type: 'api', enabled: true, models: ['text-model'] },
    ] });
    listAskConversations.mockResolvedValue({ conversations: [
      { id, title: 'Garden notes', mode: 'ask' },
      { id: 'ask_234567890_abcdef01', title: 'Planning notes', mode: 'ask' },
    ] });
    showAsk();
    const user = userEvent.setup();
    await screen.findByText('Garden notes');
    expect(getProviders).not.toHaveBeenCalled();
    await user.type(screen.getByRole('searchbox', { name: 'Search conversations' }), 'GARDEN');
    expect(screen.getByText('Garden notes')).toBeInTheDocument();
    expect(screen.queryByText('Planning notes')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Draft Produce text/ }));
    const question = screen.getByRole('textbox', { name: 'Question' });
    expect(question).toHaveFocus();
    await user.type(question, 'Write a draft');
    await user.click(screen.getByText('Scope & model'));
    await screen.findByRole('option', { name: 'Text API' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Provider' }), 'text-api');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Model' }), 'text-model');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Calendar window' }), 'custom');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Source limit' }), '24');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-01-02' } });
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-01-04' } });
    expect(screen.getByText('Up to 24 sources')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(streamAskTurn).toHaveBeenCalledWith({
      conversationId: undefined,
      requestId: expect.any(String),
      question: 'Write a draft',
      mode: 'draft',
      providerId: 'text-api',
      model: 'text-model',
      timeWindow: {
        startDate: new Date('2026-01-02T00:00:00').toISOString(),
        endDate: new Date('2026-01-04T23:59:59.999').toISOString(),
      },
      maxSources: 24,
    }, expect.any(Object));
  });

  it.each([
    ['memory', { id: 'note / one' }, 'memories', '/brain/memory'],
    ['brain-note', { subkind: 'idea', recordId: 'note / one' }, 'ideas', '/brain/memory/ideas/note%20%2F%20one'],
    ['brain-note', { subkind: 'project', recordId: 'note / one' }, 'projects', '/brain/memory/projects/note%20%2F%20one'],
  ])('opens a %s citation at the cited record', async (kind, meta, recordType, href) => {
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [{ id: 'a1', role: 'assistant', content: 'Answer', sources: [
        { id: 'source', kind, title: 'Cited record', href, meta },
      ] }] },
    });
    showAsk(`/ask/${id}`);
    await userEvent.setup().click(await screen.findByRole('button', { name: /Cited record/ }));
    expect(await screen.findByRole('heading', { name: `${recordType}: note / one` })).toBeInTheDocument();
  });
});

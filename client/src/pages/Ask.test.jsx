import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useParams } from '../lib/router/index.js';
import { getAskConversation, listAskConversations, streamAskTurn } from '../services/apiAsk.js';
import Ask from './Ask.jsx';

const { getSettings, getActiveProvider, getProviders } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
  getProviders: vi.fn(),
}));
vi.mock('../services/apiAsk.js', () => ({
  listAskConversations: vi.fn(),
  getAskConversation: vi.fn(),
  deleteAskConversation: vi.fn(),
  promoteAskTurn: vi.fn(),
  promoteAskConversation: vi.fn(),
  streamAskTurn: vi.fn(),
  stopAskTurn: vi.fn(),
}));
vi.mock('../services/apiAppShell.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings }));
vi.mock('../services/apiProviders.js', async (importOriginal) => ({ ...(await importOriginal()), getProviders }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider }));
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
  localStorage.clear();
    vi.resetAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'text-api', name: 'Text API' });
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

  it('labels how many earlier turns the model was sent and how many were not', async () => {
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [
        { id: 'q1', role: 'user', content: 'Question' },
        { id: 'a1', role: 'assistant', content: 'Answer', context: { turnsSent: 12, turnsOmitted: 3 } },
      ] },
    });
    showAsk(`/ask/${id}`);

    expect(await screen.findByTestId('ask-history-chip')).toHaveTextContent('Sent the last 12 earlier turns; 3 older turns were not sent');
  });

  it('switches mode, filters conversation titles, uses the global default model, and sends selected scope with local date bounds', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'text-api', providerName: 'Text API', model: 'text-model', effort: '' }));
    listAskConversations.mockResolvedValue({ conversations: [
      { id, title: 'Garden notes', mode: 'ask' },
      { id: 'ask_234567890_abcdef01', title: 'Planning notes', mode: 'ask' },
    ] });
    const { unmount } = showAsk();
    const user = userEvent.setup();
    await screen.findByText('Garden notes');
    expect(await screen.findByRole('button', { name: /Default model: Text API · text-model/ })).toBeInTheDocument();
    await user.type(screen.getByRole('searchbox', { name: 'Search conversations' }), 'GARDEN');
    expect(screen.getByText('Garden notes')).toBeInTheDocument();
    expect(screen.queryByText('Planning notes')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Draft Produce text/ }));
    const question = screen.getByRole('textbox', { name: 'Question' });
    expect(question).toHaveFocus();
    await user.type(question, 'Write a draft');
    await user.click(screen.getByText('Scope'));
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
    unmount();

    streamAskTurn.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    showAsk();
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Auto question');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(streamAskTurn).toHaveBeenCalledTimes(1);
    expect(streamAskTurn.mock.calls[0][0]).not.toHaveProperty('providerId');
    expect(streamAskTurn.mock.calls[0][0]).not.toHaveProperty('model');
  });

  it('puts a question the server refused for exceeding the model window back in the box', async () => {
    getAskConversation.mockResolvedValue({ conversation: { id, turns: [
      { id: 'q1', role: 'user', content: 'Earlier question' },
      { id: 'a1', role: 'assistant', content: 'Earlier answer' },
    ] } });
    streamAskTurn.mockImplementationOnce(async (_body, { onEvent }) => {
      onEvent({ event: 'error', data: { error: 'Ask prompt is 99999 characters, over the 20000-character budget', code: 'PIPELINE_CONTENT_OVER_WINDOW' } });
    });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();
    await screen.findByText('Earlier answer');
    await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Too long question');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByDisplayValue('Too long question')).toBeInTheDocument();
    expect(screen.queryByText('Too long question', { selector: 'div' })).not.toBeInTheDocument();
    expect(screen.getByText('Earlier answer')).toBeInTheDocument();
  });

  it('keeps a refused question in the composer and retries after switching models', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'local-api', providerName: 'Local API', model: 'local-model' }));
    getProviders.mockResolvedValue({
      activeProvider: 'text-api',
      providers: [{ id: 'text-api', name: 'Text API', enabled: true }],
    });
    streamAskTurn.mockRejectedValueOnce(Object.assign(new Error('The selected Ask provider is unavailable.'), {
      status: 409, code: 'ASK_PROVIDER_UNAVAILABLE',
    }));
    showAsk();
    const user = userEvent.setup();
    const picker = await screen.findByRole('button', { name: /Default model: Local API · local-model/ });
    const question = screen.getByRole('textbox', { name: 'Question' });
    await user.type(question, '  Example draft  ');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Local API · local-model is unavailable.');
    expect(question).toHaveValue('  Example draft  ');
    expect(streamAskTurn).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'local-api', model: 'local-model' }), expect.any(Object));

    await user.click(picker);
    await user.click(await screen.findByRole('button', { name: 'Use system default' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(question).toHaveValue('  Example draft  ');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(streamAskTurn).toHaveBeenCalledTimes(2);
    expect(streamAskTurn.mock.lastCall[0]).not.toHaveProperty('providerId');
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

  it('shows an erased source as deleted, without a link', async () => {
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [{ id: 'a1', role: 'assistant', content: 'Answer [1]', sources: [
        { id: 'memory:m1', kind: 'memory', title: '', snippet: '', erased: true },
      ] }] },
    });
    showAsk(`/ask/${id}`);
    expect(await screen.findByText('Source deleted')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Source deleted/ })).not.toBeInTheDocument();
  });
});

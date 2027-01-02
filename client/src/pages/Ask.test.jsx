import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, useParams } from '../lib/router/index.js';
import { getAskConversation, listAskConversations, streamAskTurn } from '../services/apiAsk.js';
import { getGoals } from '../services/apiGoals.js';
import { getResearchReport } from '../services/apiResearch.js';
import socket from '../services/socket';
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
vi.mock('../services/apiProviderListCache.js', async (importOriginal) => ({ ...(await importOriginal()), getProviders }));
vi.mock('../services/apiDefaultModel.js', async (importOriginal) => ({ ...(await importOriginal()), getActiveProvider }));
vi.mock('../services/apiGoals.js', () => ({ getGoals: vi.fn(async () => ({ goals: [] })) }));
vi.mock('../services/apiResearch.js', () => ({ getResearchReport: vi.fn() }));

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
    getGoals.mockResolvedValue({ goals: [] });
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
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'text-api', providerName: 'Text API', model: 'text-model', effort: 'high' }));
    listAskConversations.mockResolvedValue({ conversations: [
      { id, title: 'Garden notes', mode: 'ask' },
      { id: 'ask_234567890_abcdef01', title: 'Planning notes', mode: 'ask' },
    ] });
    const { unmount } = showAsk();
    const user = userEvent.setup();
    await screen.findByText('Garden notes');
    expect(await screen.findByRole('button', { name: /Default model: Text API · text-model · high/ })).toBeInTheDocument();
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
      effort: 'high',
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

  describe('with an attached research report', () => {
    const reportId = '00000000-0000-4000-8000-000000000001';
    beforeEach(() => { getResearchReport.mockResolvedValue({ id: reportId, question: 'Do otters hold hands?' }); });
    const attached = () => screen.queryByRole('group', { name: 'Attached research report' });

    it('shows the report before it is sent, and keeps it with the conversation', async () => {
      streamAskTurn.mockImplementation(async (_body, { onEvent }) => {
        onEvent({ event: 'open', data: { conversationId: id } });
        onEvent({ event: 'done', data: { turn: { id: 'answer', role: 'assistant', content: 'To stay together [1].' } } });
      });
      showAsk(`/ask?report=${reportId}`);
      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toHaveAttribute('href', `/brain/research/${reportId}`);
      expect(streamAskTurn).not.toHaveBeenCalled();
      const user = userEvent.setup();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Why?');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      expect(streamAskTurn.mock.calls[0][0]).toMatchObject({ question: 'Why?', reportId, conversationId: undefined });
      expect(await screen.findByText(/To stay together/)).toBeInTheDocument();
      expect(attached()).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Remove report' })).not.toBeInTheDocument();

      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'And then?');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      expect(streamAskTurn.mock.calls[1][0]).toMatchObject({ conversationId: id });
      expect(streamAskTurn.mock.calls[1][0]).not.toHaveProperty('reportId');
    });

    it('can be removed before the first question, and is absent from an ordinary one', async () => {
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Remove report' }));
      expect(attached()).not.toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Ordinary?');
      await user.click(screen.getByRole('button', { name: 'Send' }));
      expect(streamAskTurn.mock.calls[0][0]).not.toHaveProperty('reportId');
    });

    it('says when the report was deleted, and when a provider with tools did not get it', async () => {
      getResearchReport.mockRejectedValue(Object.assign(new Error('Report not found.'), { status: 404 }));
      getAskConversation.mockResolvedValue({ conversation: { id, reportId, turns: [
        { id: 'q1', role: 'user', content: 'Question' },
        { id: 'a1', role: 'assistant', content: 'Answer', context: { turnsSent: 0, turnsOmitted: 0, externalSourcesExcludedForTools: true, reportExcludedForTools: true } },
      ] } });
      showAsk(`/ask/${id}`);
      expect(await screen.findByText(/This report was deleted/)).toBeInTheDocument();
      expect(screen.getByText(/The attached report was not sent/)).toBeInTheDocument();
    });

    it('warns before send when the active provider has tools enabled and updates live after changing models', async () => {
      getActiveProvider.mockResolvedValue({
        id: 'codex-cli',
        name: 'Codex CLI',
        defaultModel: 'gpt-5',
        toolFreeOneShot: false,
      });
      getProviders.mockResolvedValue({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
          { id: 'text-api', name: 'Text API', enabled: true, defaultModel: 'text-model', models: ['text-model'], toolFreeOneShot: true },
        ],
      });
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByText(/this report will not be sent/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: 'Change model' }));
      const providerSelect = await screen.findByRole('combobox', { name: /Provider/i });
      await user.selectOptions(providerSelect, 'text-api');
      await user.click(screen.getByRole('button', { name: 'Save' }));

      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /Default model: Text API/ }));
      await user.click(await screen.findByRole('button', { name: 'Use system default' }));

      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    });

    it('hydrates toolFreeOneShot for legacy browser picks without that field', async () => {
      localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({
        providerId: 'codex-cli',
        providerName: 'Codex CLI',
        model: 'gpt-5',
        effort: '',
      }));
      getActiveProvider.mockResolvedValue({
        id: 'text-api',
        name: 'Text API',
        defaultModel: 'text-model',
        toolFreeOneShot: true,
      });
      getProviders.mockResolvedValue({
        activeProvider: 'text-api',
        providers: [
          { id: 'text-api', name: 'Text API', enabled: true, toolFreeOneShot: true },
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, toolFreeOneShot: false },
        ],
      });
      showAsk(`/ask?report=${reportId}`);

      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    });

    it('disables Send while loading and on transient report errors, recovering via Retry', async () => {
      getActiveProvider.mockResolvedValue({ id: 'text-api', name: 'Text API', toolFreeOneShot: true });
      getResearchReport
        .mockRejectedValueOnce(new Error('Temporary storage timeout'))
        .mockResolvedValueOnce({ id: reportId, question: 'Do otters hold hands?' });
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByText('Temporary storage timeout')).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Why?');
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Retry' }));

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
      expect(getResearchReport).toHaveBeenCalledTimes(2);
    });

    it('disables Send on 404 for unsaved report views and recovers via Remove report', async () => {
      getResearchReport.mockRejectedValue(Object.assign(new Error('Report not found.'), { status: 404 }));
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByText(/This report was deleted/)).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Why?');
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Remove report' }));
      expect(attached()).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    });

    it('disables Send on 404 for saved conversations and recovers via Start new conversation', async () => {
      getResearchReport.mockRejectedValue(Object.assign(new Error('Report not found.'), { status: 404 }));
      getAskConversation.mockResolvedValue({
        conversation: {
          id,
          reportId,
          turns: [
            { id: 'q1', role: 'user', content: 'Earlier question' },
            { id: 'a1', role: 'assistant', content: 'Earlier answer' },
          ],
        },
      });
      showAsk(`/ask/${id}`);
      const user = userEvent.setup();

      expect(await screen.findByText(/This report was deleted/)).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Follow-up?');
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

      await user.click(screen.getByRole('button', { name: 'Start new conversation' }));
      expect(await screen.findByText('Talk to your digital twin.')).toBeInTheDocument();
      expect(attached()).not.toBeInTheDocument();
    });

    it('overrides stale persisted browser-pick capability from the live active provider across false->true and true->false edits', async () => {
      localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({
        providerId: 'editable-provider',
        providerName: 'Editable Provider',
        model: 'gpt-5',
        effort: '',
        toolFreeOneShot: false,
      }));
      getActiveProvider.mockResolvedValue({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'gpt-5',
        toolFreeOneShot: true,
      });
      showAsk(`/ask?report=${reportId}`);

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

      getActiveProvider.mockResolvedValue({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'gpt-5',
        toolFreeOneShot: false,
      });
      await act(async () => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    });

    it('shows unknown state until non-active browser pick is verified and re-verifies on providers:changed for both false->true and true->false', async () => {
      localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({
        providerId: 'secondary-provider',
        providerName: 'Secondary Provider',
        model: 'm1',
        effort: '',
        toolFreeOneShot: false,
      }));
      getActiveProvider.mockResolvedValue({
        id: 'primary-provider',
        name: 'Primary Provider',
        defaultModel: 'p-model',
        toolFreeOneShot: true,
      });
      let resolveFirst;
      getProviders.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
      showAsk(`/ask?report=${reportId}`);

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      await waitFor(() => expect(getProviders).toHaveBeenCalledTimes(1));
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

      await act(async () => {
        resolveFirst({
          activeProvider: 'primary-provider',
          providers: [
            { id: 'primary-provider', name: 'Primary Provider', enabled: true, toolFreeOneShot: true },
            { id: 'secondary-provider', name: 'Secondary Provider', enabled: true, toolFreeOneShot: true },
          ],
        });
      });

      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

      let resolveSecond;
      getProviders.mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
      await act(async () => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      await waitFor(() => expect(getProviders).toHaveBeenCalledTimes(2));
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();

      await act(async () => {
        resolveSecond({
          activeProvider: 'primary-provider',
          providers: [
            { id: 'primary-provider', name: 'Primary Provider', enabled: true, toolFreeOneShot: true },
            { id: 'secondary-provider', name: 'Secondary Provider', enabled: true, toolFreeOneShot: false },
          ],
        });
      });

      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
    });

    it('clears stale disclosures, shows neutral checking copy, and disables Send while providers:changed refresh is pending in both directions', async () => {
      localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({
        providerId: 'editable-provider',
        providerName: 'Editable Provider',
        model: 'gpt-5',
        effort: '',
        toolFreeOneShot: false,
      }));
      getActiveProvider.mockResolvedValueOnce({
        id: 'editable-provider',
        name: 'Editable Provider',
        defaultModel: 'gpt-5',
        toolFreeOneShot: false,
      });
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Check privacy window');
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

      // Direction 1: false -> true held pending
      let resolveToTrue;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveToTrue = resolve; }));
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Question' }), { key: 'Enter', ctrlKey: true });
      expect(streamAskTurn).not.toHaveBeenCalled();

      await act(async () => {
        resolveToTrue({
          id: 'editable-provider',
          name: 'Editable Provider',
          defaultModel: 'gpt-5',
          toolFreeOneShot: true,
        });
      });

      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/Report inclusion is not yet confirmed/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

      // Direction 2: true -> false held pending
      let resolveToFalse;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveToFalse = resolve; }));
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Question' }), { key: 'Enter', ctrlKey: true });
      expect(streamAskTurn).not.toHaveBeenCalled();

      await act(async () => {
        resolveToFalse({
          id: 'editable-provider',
          name: 'Editable Provider',
          defaultModel: 'gpt-5',
          toolFreeOneShot: false,
        });
      });

      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Report inclusion is not yet confirmed/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    });

    it('does not trust stale DefaultModelDialog metadata saved after providers:changed while refresh is pending in both directions', async () => {
      getActiveProvider.mockResolvedValueOnce({
        id: 'codex-cli',
        name: 'Codex CLI',
        defaultModel: 'gpt-5',
        toolFreeOneShot: false,
      });
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
          { id: 'text-api', name: 'Text API', enabled: true, defaultModel: 'text-model', models: ['text-model'], toolFreeOneShot: true },
        ],
      });
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'Stale picker check');

      // Direction 1: dialog opens holding text-api as toolFreeOneShot: true, then providers:changed flips text-api to false
      await user.click(screen.getByRole('button', { name: 'Change model' }));
      const providerSelect1 = await screen.findByRole('combobox', { name: /Provider/i });
      await user.selectOptions(providerSelect1, 'text-api');

      let resolveActive1;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveActive1 = resolve; }));
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
          { id: 'text-api', name: 'Text API', enabled: true, defaultModel: 'text-model', models: ['text-model'], toolFreeOneShot: false },
        ],
      });
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Question' }), { key: 'Enter', ctrlKey: true });
      expect(streamAskTurn).not.toHaveBeenCalled();

      await act(async () => {
        resolveActive1({
          id: 'codex-cli',
          name: 'Codex CLI',
          defaultModel: 'gpt-5',
          toolFreeOneShot: false,
        });
      });
      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

      // Direction 2: dialog opens holding text-api as toolFreeOneShot: false, then providers:changed flips text-api to true
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
          { id: 'text-api', name: 'Text API', enabled: true, defaultModel: 'text-model', models: ['text-model'], toolFreeOneShot: false },
        ],
      });
      await user.click(screen.getByRole('button', { name: 'Change model' }));
      await screen.findByRole('combobox', { name: /Provider/i });

      let resolveActive2;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveActive2 = resolve; }));
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
          { id: 'text-api', name: 'Text API', enabled: true, defaultModel: 'text-model', models: ['text-model'], toolFreeOneShot: true },
        ],
      });
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

      await act(async () => {
        resolveActive2({
          id: 'codex-cli',
          name: 'Codex CLI',
          defaultModel: 'gpt-5',
          toolFreeOneShot: false,
        });
      });
      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    });

    it('does not abandon pending capability verification on stale DefaultModelDialog system save in both directions', async () => {
      getActiveProvider.mockResolvedValueOnce({
        id: 'codex-cli',
        name: 'Codex CLI',
        defaultModel: 'gpt-5',
        toolFreeOneShot: false,
      });
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: false },
        ],
      });
      showAsk(`/ask?report=${reportId}`);
      const user = userEvent.setup();

      expect(await screen.findByRole('link', { name: 'Do otters hold hands?' })).toBeInTheDocument();
      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      await user.type(screen.getByRole('textbox', { name: 'Question' }), 'System save check');

      // Direction 1: dialog opens holding codex-cli as toolFreeOneShot: false; providers:changed flips it to true
      await user.click(screen.getByRole('button', { name: 'Change model' }));
      await screen.findByRole('combobox', { name: /Provider/i });
      await user.click(screen.getByRole('checkbox', { name: /Set as system default/ }));

      let resolveActive1;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveActive1 = resolve; }));
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
      fireEvent.keyDown(screen.getByRole('textbox', { name: 'Question' }), { key: 'Enter', ctrlKey: true });
      expect(streamAskTurn).not.toHaveBeenCalled();

      await act(async () => {
        resolveActive1({
          id: 'codex-cli',
          name: 'Codex CLI',
          defaultModel: 'gpt-5',
          toolFreeOneShot: true,
        });
      });
      expect(await screen.findByText(/Each question sends this whole report to the model/)).toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();

      // Direction 2: dialog opens holding codex-cli as toolFreeOneShot: true; providers:changed flips it to false
      getProviders.mockResolvedValueOnce({
        activeProvider: 'codex-cli',
        providers: [
          { id: 'codex-cli', name: 'Codex CLI', enabled: true, defaultModel: 'gpt-5', models: ['gpt-5'], toolFreeOneShot: true },
        ],
      });
      await user.click(screen.getByRole('button', { name: /Default model:/ }));
      await screen.findByRole('combobox', { name: /Provider/i });
      await user.click(screen.getByRole('checkbox', { name: /Set as system default/ }));

      let resolveActive2;
      getActiveProvider.mockImplementationOnce(() => new Promise((resolve) => { resolveActive2 = resolve; }));
      act(() => {
        for (const fn of socket.listeners('providers:changed')) fn();
      });

      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.queryByText(/this report will not be sent/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Report inclusion is not yet confirmed/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

      await act(async () => {
        resolveActive2({
          id: 'codex-cli',
          name: 'Codex CLI',
          defaultModel: 'gpt-5',
          toolFreeOneShot: false,
        });
      });
      expect(await screen.findByText(/this report will not be sent/i)).toBeInTheDocument();
      expect(screen.queryByText(/Each question sends this whole report/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    });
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

  it('shows an inline alert when a conversation fails to load, keeps Send disabled, and recovers on Retry', async () => {
    getAskConversation
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        conversation: { id, turns: [
          { id: 'q1', role: 'user', content: 'Recovered question' },
          { id: 'a1', role: 'assistant', content: 'Recovered answer' },
        ] },
      });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load conversation');
    expect(alert).toHaveTextContent('Network timeout');

    const question = screen.getByRole('textbox', { name: 'Question' });
    await user.type(question, 'Follow-up');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('Recovered answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(getAskConversation).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a missing conversation payload and recovers via Start new conversation', async () => {
    getAskConversation.mockResolvedValueOnce({ conversation: null });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load conversation');
    expect(alert).toHaveTextContent('Conversation not found.');

    await user.click(screen.getByRole('button', { name: 'Start new conversation' }));

    expect(await screen.findByText('Talk to your digital twin.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('ignores late rejections from a cancelled conversation fetch after switching conversations', async () => {
    const otherId = 'ask_234567890_abcdef01';
    let rejectFirst;
    const firstPromise = new Promise((_resolve, reject) => { rejectFirst = reject; });
    listAskConversations.mockResolvedValue({
      conversations: [
        { id, title: 'First conversation', mode: 'ask', turnCount: 2 },
        { id: otherId, title: 'Second conversation', mode: 'ask', turnCount: 2 },
      ],
    });
    getAskConversation.mockImplementation((convId) => {
      if (convId === id) return firstPromise;
      return Promise.resolve({
        conversation: { id: otherId, turns: [
          { id: 'q2', role: 'user', content: 'Second question' },
          { id: 'a2', role: 'assistant', content: 'Second answer' },
        ] },
      });
    });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: /^Second conversation/ }));
    expect(await screen.findByText('Second answer')).toBeInTheDocument();

    rejectFirst(new Error('Stale failure'));
    await Promise.resolve();

    expect(screen.getByText('Second answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows a non-blocking retryable error in GoalPicker when getGoals rejects', async () => {
    getGoals
      .mockRejectedValueOnce(new Error('Goals service offline'))
      .mockResolvedValueOnce({
        goals: [
          { id: 'g2', title: 'Write book' },
          { id: 'g1', title: 'Build habit' },
        ],
      });
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [
        { id: 'q1', role: 'user', content: 'Question' },
        { id: 'a1', role: 'assistant', content: 'Helpful answer' },
      ] },
    });
    showAsk(`/ask/${id}`);
    const user = userEvent.setup();

    expect(await screen.findByText('Helpful answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save to Brain' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Attach to goal…' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load goals');
    expect(alert).toHaveTextContent('Goals service offline');
    expect(screen.getByRole('button', { name: 'Cancel goal picker' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const select = await screen.findByRole('combobox', { name: 'Attach to goal' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
    expect(options).toEqual(['Pick a goal…', 'Build habit', 'Write book']);
  });

  it('says Google Calendar was not searched for an answer that excluded it', async () => {
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [
        { id: 'a1', role: 'assistant', content: 'Answer', context: { turnsSent: 0, turnsOmitted: 0, googleCalendarExcluded: true } },
      ] },
    });
    showAsk(`/ask/${id}`);
    expect(await screen.findByText(/Google Calendar was not searched/)).toBeInTheDocument();
  });

  it('says calendar events and digests were not searched for a provider with tools', async () => {
    getAskConversation.mockResolvedValue({
      conversation: { id, turns: [
        { id: 'a1', role: 'assistant', content: 'Answer', context: { turnsSent: 0, turnsOmitted: 0, externalSourcesExcludedForTools: true } },
      ] },
    });
    showAsk(`/ask/${id}`);
    expect(await screen.findByText(/Calendar events and Activity Digests were not searched/)).toBeInTheDocument();
    expect(screen.queryByText(/Google Calendar was not searched/)).not.toBeInTheDocument();
  });

  it('collapses the empty sidebar on mobile, shows active mode helper text, and hides desktop shortcut hint on touch/small screens', async () => {
    showAsk();
    const user = userEvent.setup();

    await screen.findByText('Talk to your digital twin.');
    expect(screen.queryByRole('button', { name: /^Conversations/ })).not.toBeInTheDocument();

    const sidebar = document.getElementById('ask-conversations-sidebar');
    expect(sidebar).toHaveClass('hidden', 'md:block');

    const modeHelp = screen.getByTestId('ask-active-mode-help');
    expect(modeHelp).toHaveClass('sm:hidden');
    expect(modeHelp).toHaveTextContent('Ask: Answer as yourself, grounded in your own notes and goals.');

    const modeCardsGrid = screen.getByRole('button', { name: /Draft Produce text/ }).parentElement;
    expect(modeCardsGrid).toHaveClass('hidden', 'sm:grid');

    await user.click(screen.getByRole('button', { name: 'Advise' }));
    expect(modeHelp).toHaveTextContent('Advise: Coach you using your goals and constraints — push back where they conflict.');

    const shortcutHint = screen.getByText(/\+Enter to send/);
    expect(shortcutHint).toHaveClass('hidden', 'sm:block', 'pointer-coarse:hidden');
  });

  it('toggles the mobile sidebar when conversations exist and keeps ListLoadError visible when loading fails', async () => {
    listAskConversations.mockResolvedValueOnce({
      conversations: [{ id, title: 'Morning reflection', mode: 'ask', turnCount: 2 }],
    });
    const { unmount } = showAsk();
    const user = userEvent.setup();

    const toggleBtn = await screen.findByRole('button', { name: /Conversations \(1\)/ });
    const sidebar = document.getElementById('ask-conversations-sidebar');
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(sidebar).toHaveClass('hidden', 'md:block');

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'true');
    expect(sidebar).toHaveClass('block', 'md:block');
    expect(sidebar).not.toHaveClass('hidden');

    await user.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    expect(sidebar).toHaveClass('hidden', 'md:block');
    unmount();

    listAskConversations
      .mockRejectedValueOnce(new Error('Storage unavailable'))
      .mockResolvedValueOnce({
        conversations: [{ id, title: 'Recovered reflection', mode: 'ask', turnCount: 1 }],
      });
    showAsk();

    const errorAlert = await screen.findByRole('alert');
    expect(errorAlert).toHaveTextContent('Storage unavailable');
    expect(screen.getByText('Conversations (load failed)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Conversations/ })).not.toBeInTheDocument();
    const errorSidebar = document.getElementById('ask-conversations-sidebar');
    expect(errorSidebar).toHaveClass('block', 'md:block');
    expect(errorSidebar).not.toHaveClass('hidden');

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    const recoveredToggle = await screen.findByRole('button', { name: /Conversations \(1\)/ });
    expect(recoveredToggle).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('ask-conversations-sidebar')).toHaveClass('hidden', 'md:block');
  });
});

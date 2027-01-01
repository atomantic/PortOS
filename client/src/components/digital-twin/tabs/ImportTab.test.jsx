import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../services/apiDigitalTwin.js', () => ({
  getDigitalTwinImportSources: vi.fn(),
  analyzeDigitalTwinImport: vi.fn(),
  openDigitalTwinSpotifyBrowser: vi.fn(),
  importDigitalTwinSpotifyBrowser: vi.fn(),
  saveDigitalTwinImport: vi.fn(),
}));
vi.mock('../../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
}));
vi.mock('../../ui/Toast');
vi.mock('../TwinProviderPicker.jsx', () => ({
  default: ({ providers, selected }) => (
    <div data-testid="provider-picker">{providers.map((p) => p.id).join(',')}|{selected?.providerId ?? 'none'}</div>
  ),
}));

import { Link, MemoryRouter, Route, Routes } from '../../../lib/router/index.js';
import ImportTab from './ImportTab';
import { analyzeDigitalTwinImport, getDigitalTwinImportSources, importDigitalTwinSpotifyBrowser, saveDigitalTwinImport } from '../../../services/apiDigitalTwin.js';
import { getProviders } from '../../../services/apiProviders.js';
import toast from '../../ui/Toast';
import { MAX_IMPORT_DATA_CHARS } from '../../../../../server/lib/digitalTwin/inputLimits.js';
import { pressControl } from '../../../test/pressControl.js';

const SOURCE = { id: 'spotify', name: 'Spotify', format: 'zip', description: 'Listening history', sends: 'your most played artists' };
const PROVIDER = { id: 'example-provider', enabled: true, defaultModel: 'example-model' };

describe('ImportTab failed loads', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinImportSources.mockResolvedValue({ sources: [SOURCE] });
    getProviders.mockResolvedValue({ providers: [PROVIDER, { id: 'off', enabled: false }] });
  });

  it('shows a retryable error instead of an empty source grid, then the sources after Retry', async () => {
    getDigitalTwinImportSources.mockRejectedValueOnce(new Error('boom'));
    const user = userEvent.setup();
    render(<ImportTab />, { wrapper: MemoryRouter });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load import sources');
    expect(screen.queryByText('Spotify')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Spotify')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows a provider load error with Retry, keeps Spotify import blocked, and seeds the first enabled provider on retry', async () => {
    getProviders.mockRejectedValueOnce(new Error('providers down'));
    const user = userEvent.setup();
    render(<ImportTab />, { wrapper: MemoryRouter });

    await user.click(await screen.findByText('Spotify'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load AI providers');
    expect(screen.queryByTestId('provider-picker')).toBeNull();
    expect(screen.getByRole('button', { name: /Request and import history/ })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('provider-picker')).toHaveTextContent('example-provider|example-provider');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: /Request and import history/ })).toBeEnabled();
  });

  it('says that the chosen provider receives a summary, and what it holds (#26134)', async () => {
    const user = userEvent.setup();
    const { container } = render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));

    expect(screen.getByText('The summary of your Spotify data holds your most played artists.')).toBeInTheDocument();
    expect(screen.getAllByText(/sends\s+a summary of it to the AI provider you choose/)).toHaveLength(2);
    expect(screen.getByText(/The archive is removed after\s+analysis/)).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/processed\s+locally/);
  });
});

describe('ImportTab failed analysis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getDigitalTwinImportSources.mockResolvedValue({ sources: [SOURCE] });
    getProviders.mockResolvedValue({ providers: [PROVIDER] });
  });

  it.each([
    ['an unreadable reply', () => analyzeDigitalTwinImport.mockResolvedValueOnce({ error: 'The reply could not be read' })],
    ['a failed request', () => analyzeDigitalTwinImport.mockRejectedValueOnce(new Error('The reply could not be read'))],
  ])('shows %s as a failure, keeps the file, and runs again', async (_name, arrange) => {
    arrange();
    analyzeDigitalTwinImport.mockResolvedValue({ itemCount: 1, rawSummary: 'Likes long books.' });
    const user = userEvent.setup();
    const { container } = render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['[]'], 'history.json')] } });
    await screen.findByText(/^File loaded: /);
    await user.click(screen.getByRole('button', { name: 'Analyze Data' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The reply could not be read');
    expect(screen.queryByText('Analysis Complete')).toBeNull();
    expect(screen.getByText(/^File loaded: /)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Run again' }));
    expect(await screen.findByText('Analysis Complete')).toBeInTheDocument();
    expect(analyzeDigitalTwinImport.mock.calls[1][1]).toBe('[]');
  });

  it('gives the keyboard back to Analyze Data when Run again fails too', async () => {
    analyzeDigitalTwinImport.mockResolvedValue({ error: 'The reply could not be read' });
    const user = userEvent.setup();
    const { container } = render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['[]'], 'history.json')] } });
    await screen.findByText(/^File loaded: /);
    await user.click(screen.getByRole('button', { name: 'Analyze Data' }));
    await pressControl(user, await screen.findByRole('button', { name: 'Run again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Analyze Data' })).toHaveFocus());
  });

  it('refuses a file over the limit when it is chosen, and sends nothing (#26623)', async () => {
    const user = userEvent.setup();
    const { container } = render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    const choose = (size) => {
      const file = new File(['[]'], 'history.json');
      Object.defineProperty(file, 'size', { value: size });
      fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [file] } });
    };

    choose(MAX_IMPORT_DATA_CHARS + 10_000_000);
    expect(toast.error).toHaveBeenCalledWith('history.json has 47.7 MB. A file can have at most 38.1 MB.');
    expect(screen.queryByText(/^File loaded: /)).toBeNull();
    expect(screen.getByRole('button', { name: 'Analyze Data' })).toBeDisabled();
    expect(analyzeDigitalTwinImport).not.toHaveBeenCalled();

    choose(10_600_000);
    expect(await screen.findByText(/^File loaded: /)).toBeInTheDocument();
  });

  it('joins several Spotify files up to the limit, the newest first, and names those it did not read (#26794)', async () => {
    analyzeDigitalTwinImport.mockResolvedValue({ itemCount: 2 });
    const user = userEvent.setup();
    const { container } = render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    const file = (name, content, size) => {
      const made = new File([content], name);
      if (size) Object.defineProperty(made, 'size', { value: size });
      return made;
    };
    const input = container.querySelector('input[type="file"]');
    expect(input).toHaveAttribute('multiple');
    fireEvent.change(input, { target: { files: [
      file('History_2015.json', '[{"artistName":"Old"}]', MAX_IMPORT_DATA_CHARS),
      file('History_2023.json', '{"streams":[{"artistName":"B"}]}'),
      file('History_2024.json', '[{"artistName":"A"}]'),
      file('Userdata.json', '{"country":"XX"}'),
    ] } });

    expect(await screen.findByText(/^File loaded: 2 of 4 files/)).toBeInTheDocument();
    expect(screen.getByText(/^Not read: History_2015\.json, Userdata\.json\. Each needs listening history/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Analyze Data' }));
    expect(JSON.parse(analyzeDigitalTwinImport.mock.calls[0][1])).toEqual([{ artistName: 'A' }, { artistName: 'B' }]);
  });

  it('offers Replace, not Save, for a document that already exists', async () => {
    importDigitalTwinSpotifyBrowser.mockResolvedValue({
      status: 'complete',
      suggestedDocuments: [
        { filename: 'MUSIC.md', title: 'Music', content: '# Music', replaces: true },
        { filename: 'NEW.md', title: 'New', content: '# New' },
      ],
    });
    const user = userEvent.setup();
    render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    await user.click(screen.getByRole('button', { name: /Request and import history/ }));

    expect(await screen.findAllByRole('button', { name: /^Replace/ })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Save/ })).toHaveLength(1);
  });

  it('repeats the browser import when that was what failed', async () => {
    importDigitalTwinSpotifyBrowser.mockResolvedValue({ status: 'error', error: 'The reply could not be read' });
    const user = userEvent.setup();
    render(<ImportTab />, { wrapper: MemoryRouter });
    await user.click(await screen.findByText('Spotify'));
    await user.click(screen.getByRole('button', { name: /Request and import history/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent('The reply could not be read');
    // Sign-in is missing now: the button that ran is unavailable, and still has the keyboard.
    importDigitalTwinSpotifyBrowser.mockResolvedValue({ status: 'auth-required', message: 'Sign in first', livePath: '/browser/live/TAB1' });
    await pressControl(user, screen.getByRole('button', { name: 'Run again' }));
    expect(importDigitalTwinSpotifyBrowser).toHaveBeenCalledTimes(2);
    const request = await screen.findByRole('button', { name: /Request and import history/ });
    await waitFor(() => expect(request).toHaveFocus());
    expect(request).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('link', { name: 'Open the tab' })).toHaveAttribute('href', '/browser/live/TAB1');
    await user.keyboard('{Enter}');
    expect(importDigitalTwinSpotifyBrowser).toHaveBeenCalledTimes(2);
    expect(analyzeDigitalTwinImport).not.toHaveBeenCalled();
  });
});

it('moves keyboard focus to the upload panel, back to the source, to the result and to the list', async () => {
  const doc = { filename: 'BOOKS.md', title: 'Books', content: '# Books' };
  getDigitalTwinImportSources.mockResolvedValue({ sources: [SOURCE, { ...SOURCE, id: 'goodreads', name: 'Goodreads', format: 'CSV' }] });
  getProviders.mockResolvedValue({ providers: [PROVIDER] });
  analyzeDigitalTwinImport.mockResolvedValue({ itemCount: 1, suggestedDocuments: [doc] });
  const user = userEvent.setup();
  render(<ImportTab />, { wrapper: MemoryRouter });
  await pressControl(user, await screen.findByRole('button', { name: /Goodreads/ }));
  expect(screen.getByRole('group', { name: 'Goodreads' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Change Source' }));
  expect(screen.getByRole('button', { name: /Goodreads/ })).toHaveFocus();
  await user.keyboard('{Enter}');

  await user.upload(document.querySelector('input[type="file"]'), new File(['Title'], 'books.csv', { type: 'text/csv' }));
  await screen.findByText(/^File loaded: /);
  await pressControl(user, screen.getByRole('button', { name: 'Analyze Data' }));
  expect(await screen.findByRole('group', { name: 'Analysis Complete' })).toHaveFocus();
  await pressControl(user, screen.getByRole('button', { name: 'Start Over' }));
  await pressControl(user, await screen.findByRole('button', { name: 'Discard' }));
  expect(screen.getByRole('group', { name: 'Import sources' })).toHaveFocus();
});

it('says which file is loaded, and names the control by its visible text (#26682)', async () => {
  getDigitalTwinImportSources.mockResolvedValue({ sources: [{ ...SOURCE, id: 'goodreads', name: 'Goodreads', format: 'CSV' }] });
  getProviders.mockResolvedValue({ providers: [PROVIDER] });
  const user = userEvent.setup();
  render(<ImportTab />, { wrapper: MemoryRouter });
  await user.click(await screen.findByRole('button', { name: 'Goodreads' }));
  const status = screen.getByRole('status');
  expect(status).toBeEmptyDOMElement();

  await user.upload(screen.getByLabelText('Click to upload CSV file'), new File(['Title'], 'books.csv', { type: 'text/csv' }));
  await waitFor(() => expect(status).toHaveTextContent('File loaded: books.csv (5 B)'));

  await user.upload(screen.getByLabelText('books.csv loaded - click to change'), new File(['Title,Author'], 'more.csv', { type: 'text/csv' }));
  await waitFor(() => expect(status).toHaveTextContent('File loaded: more.csv (12 B)'));

  await user.click(screen.getByRole('button', { name: 'Change Source' }));
  await user.click(screen.getByRole('button', { name: 'Goodreads' }));
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(screen.getByLabelText('Click to upload CSV file')).toBeInTheDocument();
});

it('asks before a page change drops the suggested documents, and not after they are saved', async () => {
  vi.clearAllMocks();
  getDigitalTwinImportSources.mockResolvedValue({ sources: [SOURCE] });
  getProviders.mockResolvedValue({ providers: [PROVIDER] });
  analyzeDigitalTwinImport.mockResolvedValue({ itemCount: 2, suggestedDocuments: [{ filename: 'MUSIC.md', title: 'Music', content: '# Music' }] });
  saveDigitalTwinImport.mockResolvedValue({});
  const user = userEvent.setup();
  const { container } = render(
    <MemoryRouter initialEntries={['/twin']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/twin" element={<ImportTab />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await user.click(await screen.findByText('Spotify'));
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['[]'], 'history.json')] } });
  await screen.findByText(/^File loaded: /);
  await user.click(screen.getByRole('button', { name: 'Analyze Data' }));
  await screen.findByRole('button', { name: 'Save Music' });
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  await user.click(await screen.findByRole('button', { name: 'Keep them' }));
  await user.click(screen.getByRole('button', { name: 'Start Over' }));
  await user.click(await screen.findByRole('button', { name: 'Keep them' }));
  await user.click(screen.getByRole('button', { name: 'Save Music' }));
  await waitFor(() => expect(screen.queryByText('Preview content')).toBeNull());
  await user.click(screen.getByRole('link', { name: 'Leave' }));
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

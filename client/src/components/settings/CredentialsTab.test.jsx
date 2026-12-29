import { describe, expect, it, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const mock = vi.hoisted(() => ({
  getCredentialInventory: vi.fn(),
  saveCredential: vi.fn(),
}));

vi.mock('../../services/apiSystem.js', () => ({
  getCredentialInventory: mock.getCredentialInventory,
  saveCredential: mock.saveCredential,
}));

import CredentialsTab from './CredentialsTab';

const PAYLOAD = {
  headline: 'Most of PortOS works with no key at all.',
  credentials: [
    {
      id: 'huggingface',
      label: 'Hugging Face',
      unlocks: 'Authenticated model downloads.',
      tier: 'free',
      getUrl: 'https://huggingface.co/settings/tokens',
      configurePath: '/media/image?settings=1',
      feature: null,
      configured: true,
      source: 'settings',
      unavailableFeatures: [],
    },
    {
      id: 'jira',
      label: 'JIRA',
      unlocks: 'Sprint boards.',
      tier: 'metered',
      getUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
      configurePath: '/devtools/jira',
      feature: 'jira',
      configured: false,
      source: 'none',
      unavailableFeatures: [{ id: 'jira', label: 'JIRA' }],
    },
  ],
};

describe('CredentialsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.getCredentialInventory.mockResolvedValue(PAYLOAD);
  });

  it('renders presence and source, never a secret value, and links out to the existing tab', async () => {
    render(
      <MemoryRouter>
        <CredentialsTab />
      </MemoryRouter>,
    );

    expect(await screen.findByText(/Most of PortOS works with no key at all/)).toBeTruthy();
    expect(screen.getByText('Hugging Face')).toBeTruthy();
    expect(screen.getByText('Configured')).toBeTruthy();
    expect(screen.getByText('Settings')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Hugging Face settings' })).toHaveAttribute('href', '/media/image?settings=1');
    expect(screen.getByRole('link', { name: 'Get a key for Hugging Face' })).toHaveAttribute('href', PAYLOAD.credentials[0].getUrl);
    expect(screen.getByRole('link', { name: 'Get a key for JIRA' })).toHaveAttribute('href', PAYLOAD.credentials[1].getUrl);
    expect(screen.getByText('Currently unavailable: JIRA')).toBeTruthy();
    expect(screen.queryByText(/hf_/)).toBeNull();
    expect(JSON.stringify(PAYLOAD)).not.toMatch(/hf_this/);
  });

  it('orders the service cards alphabetically by name', async () => {
    mock.getCredentialInventory.mockResolvedValue({ ...PAYLOAD, credentials: [...PAYLOAD.credentials].reverse() });
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    await screen.findByText('JIRA');
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Hugging Face', 'JIRA']);
  });

  it('combines local search and status, clears filters and distinguishes unavailable and empty results', async () => {
    const unknown = { id: 'zeta', label: 'Zeta', verification: 'unavailable', source: 'none' };
    mock.getCredentialInventory.mockResolvedValue({ credentials: [...PAYLOAD.credentials, unknown] });
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    const search = await screen.findByRole('searchbox');
    const status = screen.getByLabelText('Status');
    const headings = () => screen.queryAllByRole('heading', { level: 3 }).map(row => row.textContent);
    for (const [filter, expected] of [['configured', 'Hugging Face'], ['missing', 'JIRA'], ['unverified', 'Zeta']]) {
      fireEvent.change(status, { target: { value: filter } });
      expect(headings()).toEqual([expected]);
    }
    fireEvent.change(search, { target: { value: ' jira ' } });
    expect(screen.getByText('No integrations match these filters.')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveFocus();
    expect(headings()).toEqual(['Hugging Face', 'JIRA', 'Zeta']);
    expect(screen.queryByRole('button', { name: /edit .* key|set up .* key/i })).toBeNull();
    expect(mock.getCredentialInventory).toHaveBeenCalledTimes(1);
  });

  it('discards a hidden draft and keeps pending save feedback with its integration', async () => {
    const [first, second] = PAYLOAD.credentials.map(row => ({ ...row, editable: true }));
    mock.getCredentialInventory.mockResolvedValue({ credentials: [first, second] });
    let finish;
    mock.saveCredential.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    const search = await screen.findByRole('searchbox');
    const editFirst = () => fireEvent.click(screen.getByRole('button', { name: 'Edit Hugging Face key' }));
    const editSecond = () => fireEvent.click(screen.getByRole('button', { name: 'Set up JIRA key' }));
    expect(screen.queryByLabelText(/new .* key/i)).toBeNull();
    editFirst();
    fireEvent.change(screen.getByLabelText('New Hugging Face key'), { target: { value: 'discard-me' } });
    fireEvent.change(search, { target: { value: 'JIRA' } });
    editSecond();
    expect(screen.queryByLabelText('New Hugging Face key')).toBeNull();
    expect(screen.getByLabelText('New JIRA key')).toHaveValue('');
    expect(mock.saveCredential).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    editFirst();
    const field = screen.getByLabelText('New Hugging Face key');
    expect(field).toHaveValue('');
    fireEvent.change(field, { target: { value: 'replacement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key for Hugging Face' }));
    fireEvent.change(search, { target: { value: ' sprint BOARDS ' } });
    editSecond();
    finish(first);
    expect(await screen.findByText('Hugging Face: Key saved privately.')).toHaveAttribute('role', 'status');
    expect(screen.getByLabelText('New JIRA key')).toHaveValue('');
  });

  it('retains a failed draft for retry and restores focus when the saved row leaves its status filter', async () => {
    const missing = { ...PAYLOAD.credentials[1], editable: true };
    mock.getCredentialInventory.mockResolvedValue({ credentials: [missing] });
    mock.saveCredential.mockRejectedValueOnce(new Error('Could not save key'))
      .mockResolvedValueOnce({ ...missing, configured: true, source: 'settings' });
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    const search = await screen.findByRole('searchbox');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'missing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set up JIRA key' }));
    const input = screen.getByLabelText('New JIRA key');
    fireEvent.change(input, { target: { value: 'retry-example' } });
    const save = screen.getByRole('button', { name: 'Save key for JIRA' });
    fireEvent.click(save);
    expect(await screen.findByText('Could not save key')).toBeVisible();
    expect(input).toHaveValue('retry-example');
    save.focus();
    fireEvent.click(save);
    expect(await screen.findByText('JIRA: Key saved privately.')).toBeVisible();
    expect(search).toHaveFocus();
    expect(screen.queryByRole('heading', { name: 'JIRA' })).toBeNull();
  });

  it('lays credential cards out in a responsive two-column grid without a width clamp', async () => {
    const { container } = render(
      <MemoryRouter>
        <CredentialsTab />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Hugging Face')).toBeTruthy();
    const grid = container.querySelector('.grid.grid-cols-1.lg\\:grid-cols-2');
    expect(grid).toBeTruthy();
    expect(container.querySelector('.max-w-3xl')).toBeNull();
  });

  it('announces a failed credential inventory read', async () => {
    mock.getCredentialInventory.mockRejectedValueOnce(new Error('Credential inventory unavailable'));
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Credential inventory unavailable');
    expect(screen.queryByText(/no credentials are registered/i)).toBeNull();
    mock.getCredentialInventory.mockResolvedValueOnce({ credentials: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/no credentials are registered/i)).toBeVisible();
  });

  it('does not render a self-link when configurePath is the credentials page', async () => {
    mock.getCredentialInventory.mockResolvedValue({
      headline: 'Credential status',
      credentials: [{
        id: 'google-cloud',
        label: 'Google Cloud',
        unlocks: 'Image generation.',
        tier: 'metered',
        configurePath: '/settings/credentials',
        configured: false,
        source: 'none',
        unavailableFeatures: [],
      }],
    });
    render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
    expect(await screen.findByText('Google Cloud')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open Google Cloud settings' })).toBeNull();
  });

  it('renders verification failures as unknown instead of not configured', async () => {
    mock.getCredentialInventory.mockResolvedValue({
      headline: 'Credential status',
      credentials: [{
        id: 'github',
        label: 'GitHub',
        unlocks: 'Repositories',
        tier: 'free',
        configured: null,
        source: 'none',
        verification: 'unavailable',
        unavailableFeatures: [],
      }],
    });

    render(
      <MemoryRouter>
        <CredentialsTab />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Could not verify')).toBeInTheDocument();
    expect(screen.queryByText('Not configured')).not.toBeInTheDocument();
  });
});

it('saves and clears a write-only key with immediate feedback and no displayed stored value', async () => {
  const row = { ...PAYLOAD.credentials[0], editable: true };
  mock.getCredentialInventory.mockResolvedValue({ ...PAYLOAD, credentials: [row] });
  mock.saveCredential.mockResolvedValue(row);
  render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Hugging Face key' }));
  const input = screen.getByLabelText('New Hugging Face key');
  expect(input.value).toBe('');
  fireEvent.change(input, { target: { value: 'hf_example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save key for Hugging Face' }));
  expect(screen.getByRole('status').textContent).toBe('Saving…');
  await waitFor(() => expect(input.value).toBe(''));
  expect(mock.saveCredential).toHaveBeenCalledWith('huggingface', 'hf_example', { silent: true });
  fireEvent.click(screen.getByRole('button', { name: 'Clear saved key for Hugging Face' }));
  const confirmation = () => within(screen.getByRole('group', { name: 'Clear the saved Hugging Face key?' }));
  expect(mock.saveCredential).toHaveBeenCalledTimes(1);
  fireEvent.click(confirmation().getByRole('button', { name: 'Cancel' }));
  expect(mock.saveCredential).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Clear saved key for Hugging Face' }));
  fireEvent.click(confirmation().getByRole('button', { name: 'Clear key' }));
  await waitFor(() => expect(mock.saveCredential).toHaveBeenCalledWith('huggingface', '', { silent: true }));
  expect(await screen.findByText('Saved key cleared. External credentials may still apply.')).toBeInTheDocument();
});

it('loads a downloaded key file into the write-only draft and saves its contents', async () => {
  const row = { ...PAYLOAD.credentials[0], id: 'example-cloud', label: 'Example Cloud', editable: true, keyFile: '.json' };
  mock.getCredentialInventory.mockResolvedValue({ ...PAYLOAD, credentials: [row] });
  mock.saveCredential.mockResolvedValue(row);
  render(<MemoryRouter><CredentialsTab /></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Example Cloud key' }));
  const input = screen.getByLabelText('New Example Cloud key');
  const keyJson = '{"type":"service_account","project_id":"example-project"}';
  const file = new File([`${keyJson}\n`], 'example-key.json', { type: 'application/json' });
  fireEvent.change(screen.getByLabelText('Open .json key file for Example Cloud'), { target: { files: [file] } });
  await waitFor(() => expect(input.value).toBe(keyJson));
  expect(screen.getByRole('status').textContent).toMatch(/Loaded example-key\.json/);
  expect(screen.queryByText(/example-project/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Save key for Example Cloud' }));
  await waitFor(() => expect(mock.saveCredential).toHaveBeenCalledWith('example-cloud', keyJson, { silent: true }));
});

it('says a .env-only key is not configured and where to put it', async () => {
  const row = {
    id: 'fal', label: 'fal.ai', unlocks: 'Video generation.', tier: 'metered', editable: true,
    configured: false, source: 'env-file-unread', unavailableFeatures: [],
  };
  const other = { ...row, id: 'openai', label: 'OpenAI', editable: false };
  mock.getCredentialInventory.mockResolvedValue({ ...PAYLOAD, credentials: [row, other] });
  render(<MemoryRouter><CredentialsTab /></MemoryRouter>);

  expect(await screen.findByText(/does not read it from there\. Save it here\./)).toBeTruthy();
  expect(screen.getByText(/does not read it from there\. Add it on the provider instead\./)).toBeTruthy();
  expect(screen.getAllByText('Not configured')).toHaveLength(2);
});

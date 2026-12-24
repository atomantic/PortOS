import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { pressControl } from '../../../test/pressControl.js';

vi.mock('../../../services/apiProviders.js', () => ({ getProviders: vi.fn(), getProviderCatalog: vi.fn(), createProviderPreset: vi.fn() }));
vi.mock('../../../services/apiLocalLlm', () => ({ getVisionModels: vi.fn(), getToolUseModels: vi.fn() }));
vi.mock('../../../services/apiDigitalTwin.js', () => ({ analyzeIdentityImage: vi.fn(), saveIdentityImageDocument: vi.fn() }));

import AppearanceTab from './AppearanceTab';
import { MemoryRouter } from '../../../lib/router/index.js';
import { getProviders } from '../../../services/apiProviders.js';
import { getVisionModels } from '../../../services/apiLocalLlm';
import { analyzeIdentityImage, saveIdentityImageDocument } from '../../../services/apiDigitalTwin.js';

const TERMINAL = { id: 'claude-code-tui', name: 'Terminal', type: 'tui', command: 'claude', enabled: true, defaultModel: 'opus', models: ['opus'] };
const LOCAL = { id: 'ollama', name: 'Local', type: 'api', enabled: true, endpoint: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen3.6:35b', models: ['qwen3.6:35b', 'example-sees:30b'] };
const CLOUD = { id: 'cloud', name: 'Cloud', type: 'api', enabled: true, endpoint: 'https://api.example.com/v1', defaultModel: 'omni-1', models: ['omni-1'] };

const show = async (providers, visionModels = []) => {
  getProviders.mockResolvedValue({ activeProvider: TERMINAL.id, providers });
  getVisionModels.mockResolvedValue({ models: visionModels.map((id) => ({ id, backend: 'ollama', providerId: 'ollama', vision: true })) });
  const { container } = render(<MemoryRouter><AppearanceTab /></MemoryRouter>);
  fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['example'], 'photo.png', { type: 'image/png' })] } });
  await screen.findByAltText('Selected');
};
const analyze = () => screen.getByRole('button', { name: 'Analyze' });

describe('AppearanceTab provider choice with a terminal provider as the default', () => {
  beforeEach(() => vi.clearAllMocks());

  it('lists API providers and local models that see images, and analyzes with the one shown', async () => {
    analyzeIdentityImage.mockResolvedValue({ summary: 'An example summary' });
    await show([TERMINAL, LOCAL, CLOUD], ['example-sees:30b']);

    await waitFor(() => expect(screen.getByLabelText('Model')).toHaveValue('example-sees:30b'));
    expect(within(screen.getByLabelText('Model')).queryByRole('option', { name: 'qwen3.6:35b' })).toBeNull();
    const providerSelect = screen.getByLabelText('Vision provider');
    expect(within(providerSelect).queryByRole('option', { name: /Terminal/ })).toBeNull();

    fireEvent.change(providerSelect, { target: { value: 'cloud' } });
    fireEvent.click(analyze());
    expect(await screen.findByText('An example summary')).toBeInTheDocument();
    expect(analyzeIdentityImage).toHaveBeenCalledWith(
      { imageDataUrl: expect.stringMatching(/^data:image\/png;base64,/), providerId: 'cloud', model: 'omni-1' },
      { silent: true },
    );
  });

  it.each([
    ['no API provider', [TERMINAL], /No API provider with a vision-capable model/, '/ai/presets'],
    ['no local model that sees images', [TERMINAL, LOCAL], /no vision-capable model installed/, '/models/llms?source=recommended'],
  ])('with %s, says what is missing, links to the setup and keeps Analyze disabled', async (_name, providers, message, href) => {
    await show(providers);

    const notice = await screen.findByText(message);
    expect(within(notice).getByRole('link')).toHaveAttribute('href', href);
    expect(analyze()).toBeDisabled();
  });
});

describe('AppearanceTab saving the identity document (#26622)', () => {
  const NOTICE = /APPEARANCE\.md already exists\. Replace overwrites its whole text\./;
  const analyzed = async (suggestedDocument) => {
    analyzeIdentityImage.mockResolvedValue({ summary: 'An example summary', suggestedDocument: { filename: 'APPEARANCE.md', title: 'Appearance & Presentation', content: '# Example', ...suggestedDocument } });
    saveIdentityImageDocument.mockResolvedValue({ filename: 'APPEARANCE.md' });
    await show([CLOUD]);
    await waitFor(() => expect(analyze()).toBeEnabled());
    fireEvent.click(analyze());
    await screen.findByLabelText('Identity document');
  };

  beforeEach(() => vi.clearAllMocks());

  it('says that the reply could not be read', async () => {
    analyzeIdentityImage.mockResolvedValue({ error: 'Failed to parse', rawResponse: 'not JSON' });
    await show([CLOUD]);
    await waitFor(() => expect(analyze()).toBeEnabled());
    fireEvent.click(analyze());
    expect(await screen.findByRole('alert')).toHaveTextContent('The model response could not be parsed');
  });

  it('asks before the photo and the unsaved document go, and not after the document is saved', async () => {
    await analyzed();
    const user = userEvent.setup();
    const remove = () => user.click(screen.getByRole('button', { name: 'Remove photo' }));
    await remove();
    await user.click(screen.getByRole('button', { name: 'Keep it' }));
    expect(screen.getByLabelText('Identity document')).toHaveValue('# Example');
    await user.click(screen.getByRole('button', { name: 'Save as identity document' }));
    await screen.findByRole('button', { name: 'Saved' });
    await remove();
    expect(screen.queryByLabelText('Identity document')).toBeNull();
  });

  it('says that the document exists and offers Replace', async () => {
    await analyzed({ replaces: true });
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save as identity document' })).toBeNull();
  });

  it('saves a first document without that notice, then asks with Replace', async () => {
    await analyzed();
    expect(screen.queryByText(NOTICE)).toBeNull();
    const user = userEvent.setup();
    await pressControl(user, screen.getByRole('button', { name: 'Save as identity document' }));

    const save = await screen.findByRole('button', { name: 'Saved' });
    await waitFor(() => expect(save).toHaveFocus());
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    expect(saveIdentityImageDocument).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Identity document'), { target: { value: '# Edited' } });
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace' })).toBeEnabled();
  });
});

it('moves keyboard focus to Remove photo, and back to the Photo field', async () => {
  getProviders.mockResolvedValue({ providers: [CLOUD] });
  getVisionModels.mockResolvedValue({ models: [] });
  const user = userEvent.setup();
  render(<MemoryRouter><AppearanceTab /></MemoryRouter>);
  const field = screen.getByLabelText(/Choose a photo/);
  field.focus();
  await user.keyboard('{Shift}');
  fireEvent.change(field, { target: { files: [new File(['example'], 'photo.png', { type: 'image/png' })] } });
  const remove = await screen.findByRole('button', { name: 'Remove photo' });
  expect(remove).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('group', { name: 'Photo' })).toHaveFocus();
});

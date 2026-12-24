import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: vi.fn(),
  getProviderCatalog: vi.fn(),
  createProviderPreset: vi.fn(),
}));
vi.mock('../../services/apiLocalLlm', () => ({ getVisionModels: vi.fn(), getToolUseModels: vi.fn() }));

import Picker from './VisionProviderPicker';
import { MemoryRouter } from '../../lib/router/index.js';
import { getProviderCatalog, getProviders } from '../../services/apiProviders.js';
import { __resetProviderCatalogCache } from '../../hooks/useProviderCatalog.js';
import { COMPOSE_OPTION_VALUE } from '../../lib/providers/providerSelection.js';
import { getVisionModels } from '../../services/apiLocalLlm';

// A local backend whose ONLY vision-capable model belongs to a family the
// client id regex predates — the `gemma4` gap, restaged with a placeholder id
// so it keeps testing the GAP rather than whichever families the regex has
// since learned. Regex-only, this picker renders empty.
const VLM_ID = 'muse-glimmer:30b';
const OLLAMA = {
  id: 'ollama',
  name: 'Ollama',
  type: 'api',
  enabled: true,
  endpoint: 'http://127.0.0.1:11434',
  defaultModel: 'qwen3.6:35b',
  models: ['qwen3.6:35b', VLM_ID, 'nomic-embed-text'],
};

// Cloud providers are never id-filtered — the regex is a local-name heuristic.
const CLOUD = {
  id: 'cloud-api',
  name: 'Cloud API',
  type: 'api',
  enabled: true,
  defaultModel: 'omni-1',
  models: ['omni-1', 'omni-1-mini'],
};

const VisionProviderPicker = (props) => <MemoryRouter><Picker {...props} /></MemoryRouter>;
const modelSelect = () => screen.getByLabelText('Model');

beforeEach(() => {
  vi.clearAllMocks();
  getProviders.mockResolvedValue({ providers: [OLLAMA] });
  getVisionModels.mockResolvedValue({ models: [] });
});

describe('VisionProviderPicker', () => {
  it('offers only API combinations, since image analysis runs on nothing else', async () => {
    __resetProviderCatalogCache();
    getProviders.mockResolvedValue({ providers: [CLOUD] });
    getProviderCatalog.mockResolvedValue({
      harnesses: [
        { id: 'claude', label: 'Claude Code', modes: ['cli', 'tui'], enabled: true, detected: true },
        { id: 'direct', label: 'Direct API', modes: ['api'], enabled: true, detected: true },
      ],
      services: [{ slug: 'example', label: 'Example', plan: 'paid', enabled: true, credentialVia: 'stored', readiness: 'ready', catalog: { models: ['example-model'] } }],
      bootstraps: [],
      compatibility: { claude: ['example'], direct: ['example'] },
      effortLevels: {},
      effortLevelsByModel: {},
      presets: [],
    });
    render(<VisionProviderPicker onChange={vi.fn()} />);

    fireEvent.change(await screen.findByLabelText('Vision provider'), { target: { value: COMPOSE_OPTION_VALUE } });
    const harness = within(await screen.findByRole('dialog')).getByRole('combobox', { name: 'Harness' });
    await waitFor(() => expect(within(harness).getByRole('option', { name: /Direct API/ })).toBeInTheDocument());
    expect(within(harness).queryByRole('option', { name: /Claude Code/ })).toBeNull();
  });

  it('offers a VLM the client id regex does not recognize, once the server list lands', async () => {
    getVisionModels.mockResolvedValue({
      models: [{ id: VLM_ID, backend: 'ollama', providerId: 'ollama', vision: true }],
    });
    const onChange = vi.fn();
    render(<VisionProviderPicker onChange={onChange} />);

    // The auto-pick is lifted, so the caller's "Run" gate (`!!vision.model`) opens.
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: 'ollama', model: VLM_ID, noVisionModel: false }),
    ));
    expect(modelSelect()).toHaveValue(VLM_ID);
    expect(within(modelSelect()).getByRole('option', { name: VLM_ID })).toBeInTheDocument();
    expect(screen.queryByText(/no vision-capable model installed/i)).not.toBeInTheDocument();
  });

  it('still blocks with an explanation when the backend really has no VLM', async () => {
    // The scan settles reporting nothing installed — regex-only is then the best
    // answer available, and it also finds nothing.
    render(<VisionProviderPicker onChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/no vision-capable model installed/i)).toBeInTheDocument());
    expect(screen.queryByLabelText('Model')).not.toBeInTheDocument();
  });

  it('does not flash the blocker while the capability scan is still in flight', async () => {
    let settle;
    getVisionModels.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    const onChange = vi.fn();
    render(<VisionProviderPicker onChange={onChange} />);

    // Providers have loaded and the regex found nothing — but "don't know yet"
    // must not render as "none installed".
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(screen.queryByText(/no vision-capable model installed/i)).not.toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ noVisionModel: false, loading: true }),
    );

    settle({ models: [] });
    await waitFor(() => expect(screen.getByText(/no vision-capable model installed/i)).toBeInTheDocument());
  });

  it('leaves a cloud provider unfiltered while the scan is pending', async () => {
    getProviders.mockResolvedValue({ providers: [CLOUD] });
    getVisionModels.mockReturnValue(new Promise(() => {}));
    render(<VisionProviderPicker onChange={vi.fn()} />);

    // No local backend selected → nothing to wait for; the cloud list is final.
    await waitFor(() => expect(modelSelect()).toHaveValue('omni-1'));
    expect(screen.queryByText(/no vision-capable model installed/i)).not.toBeInTheDocument();
  });

  it('explains the empty case when no provider is configured at all', async () => {
    getProviders.mockResolvedValue({ providers: [] });
    render(<VisionProviderPicker onChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText(/No API provider with a vision-capable model/i)).toBeInTheDocument());
  });

  it('says the provider list could not be read, and reads it again on Retry', async () => {
    getProviders.mockRejectedValueOnce(new Error('Server offline')).mockResolvedValue({ providers: [CLOUD] });
    render(<VisionProviderPicker onChange={vi.fn()} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load providers — Server offline');
    expect(screen.queryByText(/No API provider/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(modelSelect()).toHaveValue('omni-1'));
  });
});

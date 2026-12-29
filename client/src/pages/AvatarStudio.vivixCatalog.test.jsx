import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import { installFakeVivixLive, removeFakeVivixLive } from '../test/fakeVivixLive.js';

const mockRequest = vi.hoisted(() => vi.fn());

vi.mock('../services/apiCore.js', async (importOriginal) => ({
  ...await importOriginal(),
  request: mockRequest,
}));

const { invalidateVivixCatalog } = await import('../services/apiVivixCatalog.js');
const { default: AvatarStudio } = await import('./AvatarStudio.jsx');
const { default: CredentialsTab } = await import('../components/settings/CredentialsTab.jsx');

const VIVIX_ROW = {
  id: 'vivix',
  label: 'Vivix',
  unlocks: 'Streaming avatar and video generation.',
  tier: 'metered',
  editable: true,
  configurePath: '/settings/credentials',
  unavailableFeatures: [],
};

function createBackendState(initialKey = '') {
  const state = {
    key: initialKey,
    voicesByKey: {
      'key-a': [{ id: 'voice-a', name: 'Voice A' }],
      'key-b': [{ id: 'voice-b', name: 'Voice B' }],
      'key-ext': [{ id: 'voice-ext', name: 'External Voice' }],
    },
    catalogRequests: 0,
    voiceRequests: 0,
  };

  mockRequest.mockImplementation(async (path, options = {}) => {
    if (path === '/video-gen/vivix-models' || path === '/video-gen/vivix-models/refresh') {
      state.catalogRequests += 1;
      if (!state.key) {
        return {
          available: ['vivix-w1.2', 'vivix-a1-stream'],
          models: [],
          unsupported: [],
          balances: [],
          bundled: true,
          stale: true,
          keyConfigured: false,
          credentialId: null,
          error: 'no Vivix API key is configured (Settings → Credentials)',
        };
      }
      return {
        available: ['vivix-a1-stream'],
        models: [{ name: 'vivix-a1-stream' }],
        unsupported: [],
        balances: [{ scope: 'A', available: 120 }],
        bundled: false,
        stale: false,
        keyConfigured: true,
        credentialId: `opaque-${state.key}`,
        error: null,
      };
    }

    if (path === '/video-gen/vivix-live/voices') {
      state.voiceRequests += 1;
      if (!state.key) throw new Error('Add a Vivix API key in Settings → Credentials first');
      return { voices: state.voicesByKey[state.key] || [] };
    }

    if (path === '/settings/credentials') {
      return {
        headline: 'Most of PortOS works with no key at all.',
        credentials: [{
          ...VIVIX_ROW,
          configured: !!state.key,
          source: state.key ? 'settings' : 'none',
        }],
      };
    }

    if (path === '/settings/credentials/vivix' && options.method === 'PUT') {
      const { value } = JSON.parse(options.body || '{}');
      state.key = value;
      return {
        ...VIVIX_ROW,
        configured: !!state.key,
        source: state.key ? 'settings' : 'none',
      };
    }

    throw new Error(`Unexpected request: ${options.method || 'GET'} ${path}`);
  });

  return state;
}

async function renderApp(initialPath = '/media/avatar-studio') {
  const router = createMemoryRouter([
    { path: '/media/avatar-studio', element: <AvatarStudio /> },
    { path: '/settings/credentials', element: <CredentialsTab /> },
    { path: '/other', element: <div>Other page</div> },
  ], { initialEntries: [initialPath] });
  let view;
  await act(async () => {
    view = render(<RouterProvider router={router} />);
  });
  return { ...view, router };
}

async function navigate(router, path) {
  await act(async () => {
    await router.navigate(path);
  });
}

async function click(element) {
  await act(async () => {
    fireEvent.click(element);
  });
}

beforeEach(() => {
  installFakeVivixLive();
  mockRequest.mockReset();
  invalidateVivixCatalog();
});

afterEach(() => {
  cleanup();
  removeFakeVivixLive();
  invalidateVivixCatalog();
});

describe('AvatarStudio + real Vivix catalog cache & Credentials round trip', () => {
  it('completes the setup round trip: link to Credentials -> save key -> return to Avatar Studio -> refetches catalog and loads voices immediately', async () => {
    const backend = createBackendState('');
    const { router } = await renderApp();

    const credentialsLink = screen.getByRole('link', { name: 'Open Settings → Credentials' });
    expect(credentialsLink).toHaveAttribute('href', '/settings/credentials');
    expect(screen.getByRole('option', { name: 'Add a Vivix API key first' })).toBeInTheDocument();
    expect(backend.catalogRequests).toBe(1);
    expect(backend.voiceRequests).toBe(0);

    await click(credentialsLink);
    await click(screen.getByRole('button', { name: 'Set up Vivix key' }));
    const input = screen.getByLabelText('New Vivix key');
    fireEvent.change(input, { target: { value: 'key-a' } });
    await click(screen.getByRole('button', { name: 'Save key for Vivix' }));
    expect(screen.getByText('Key saved privately.')).toBeInTheDocument();

    await navigate(router, '/media/avatar-studio');

    expect(screen.getByRole('option', { name: 'Voice A' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Settings → Credentials' })).not.toBeInTheDocument();
    expect(backend.catalogRequests).toBe(2);
    expect(backend.voiceRequests).toBe(1);
  });

  it('refreshes voices and replaces stale selection when the key rotates across a same-keyConfigured refresh', async () => {
    const backend = createBackendState('key-a');
    await renderApp();

    expect(screen.getByRole('option', { name: 'Voice A' })).toBeInTheDocument();
    expect(screen.getByLabelText('Voice')).toHaveValue('voice-a');
    expect(backend.voiceRequests).toBe(1);

    backend.key = 'key-b';
    await click(screen.getByRole('button', { name: 'Refresh models' }));

    expect(screen.getByRole('option', { name: 'Voice B' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Voice A' })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Voice')).toHaveValue('voice-b');
    expect(backend.voiceRequests).toBe(2);
  });

  it('clears stale voices and skips voice fetches after clearing the Vivix key in CredentialsTab', async () => {
    const backend = createBackendState('key-a');
    const { router } = await renderApp();

    expect(screen.getByRole('option', { name: 'Voice A' })).toBeInTheDocument();
    expect(backend.voiceRequests).toBe(1);

    await navigate(router, '/settings/credentials');
    await click(screen.getByRole('button', { name: 'Edit Vivix key' }));
    await click(screen.getByRole('button', { name: 'Clear saved key for Vivix' }));
    const confirmGroup = screen.getByRole('group', { name: 'Clear the saved Vivix key?' });
    await click(within(confirmGroup).getByRole('button', { name: 'Clear key' }));
    expect(screen.getByText('Saved key cleared. External credentials may still apply.')).toBeInTheDocument();

    await navigate(router, '/media/avatar-studio');

    expect(screen.getByRole('link', { name: 'Open Settings → Credentials' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Add a Vivix API key first' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Voice A' })).not.toBeInTheDocument();
    expect(backend.voiceRequests).toBe(1);
  });

  it('revalidates a cached missing-key snapshot on remount even when the key was added externally', async () => {
    const backend = createBackendState('');
    const { router } = await renderApp();

    expect(screen.getByRole('option', { name: 'Add a Vivix API key first' })).toBeInTheDocument();
    expect(backend.catalogRequests).toBe(1);
    expect(backend.voiceRequests).toBe(0);

    await navigate(router, '/other');
    expect(screen.getByText('Other page')).toBeInTheDocument();

    backend.key = 'key-ext';
    await navigate(router, '/media/avatar-studio');

    expect(screen.getByRole('option', { name: 'External Voice' })).toBeInTheDocument();
    expect(backend.catalogRequests).toBe(2);
    expect(backend.voiceRequests).toBe(1);
  });
});

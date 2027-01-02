import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

// One fake socket shared by the test and the component: `on` records the
// component's handlers so a test can drive `detect:*` / `standardize:*` frames.
const handlers = {};
const emit = vi.fn();
const fakeSocket = {
  on: vi.fn((event, fn) => { handlers[event] = fn; }),
  emit,
  disconnect: vi.fn(),
};

vi.mock('../../../server/lib/realtime/client.js', () => ({ io: vi.fn(() => fakeSocket) }));

vi.mock('../services/apiDefaultModel.js', () => ({
  getActiveProvider: vi.fn(() => Promise.resolve({ id: 'provider-1', name: 'Example Provider' })),
}));
vi.mock('../services/apiScaffold.js', () => ({
  getDirectories: vi.fn(() => Promise.resolve({ currentPath: '/srv/example-app', directories: [] })),
}));
vi.mock('../services/apiApps.js', () => ({
  createApp: vi.fn(() => Promise.resolve({ id: 'app-1' })),
  setupAppProject: vi.fn(() => Promise.resolve({ success: true, task: { id: 'setup-task-1' } })),
}));
vi.mock('../hooks/useRunWithPicker.js', () => ({
  default: vi.fn(() => ({
    selectorProps: {
      providers: [],
      selectedProviderId: '',
      selectedModel: '',
      availableModels: [],
      loading: false,
      onProviderChange: vi.fn(),
      onModelChange: vi.fn(),
    },
    pin: { provider: undefined, model: undefined, effort: undefined },
  })),
}));
vi.mock('../components/ProviderModelSelector', () => ({
  default: () => <div data-testid="provider-model-selector" />,
}));

vi.mock('../components/ui/Toast');

import CreateApp from './CreateApp';
import { getDirectories } from '../services/apiScaffold.js';
import { createApp, setupAppProject } from '../services/apiApps.js';
import toast from '../components/ui/Toast';

/**
 * Render the wizard and drive detection to completion for the given app type.
 * The default is a REAL type streamingDetect emits — the standardize card is
 * gated on a positive list now, so a made-up placeholder would be refused.
 */
const detectApp = async (result = { type: 'single-node-server', name: 'Example App' }) => {
  render(<MemoryRouter><CreateApp /></MemoryRouter>);
  // Let the mount effects (provider + default directory) settle.
  await act(async () => {});
  await act(async () => {
    handlers['detect:complete']({ success: true, result });
  });
};

const standardizeEmits = () => emit.mock.calls.filter(([event]) => event === 'standardize:start');

describe('CreateApp — PM2 standardization is opt-in', () => {
  beforeEach(() => {
    emit.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  it('does not write an ecosystem config on its own when detection completes', async () => {
    await detectApp();

    // The wizard used to fire this automatically, dropping an
    // ecosystem.config.cjs into any imported repo — PM2-managed or not.
    expect(standardizeEmits()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Standardize PM2 config' })).toBeEnabled();
    expect(screen.getByText(/You can run it later from the app’s Overview tab\./)).toBeInTheDocument();
  });

  it('standardizes only once the user asks for it', async () => {
    const user = userEvent.setup();
    await detectApp();

    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));

    expect(standardizeEmits()).toEqual([
      ['standardize:start', { repoPath: '/srv/example-app', providerId: 'provider-1', overwriteEcosystem: false }]
    ]);
  });

  it('offers no standardization for app types PortOS never runs under PM2', async () => {
    await detectApp({ type: 'ios-native', name: 'Example iOS App' });

    expect(screen.queryByRole('button', { name: 'Standardize PM2 config' })).toBeNull();
    expect(standardizeEmits()).toHaveLength(0);
  });

  it('offers no standardization for non-Node runtimes', async () => {
    // The standardizer's prompt opens "You are analyzing a Node.js application";
    // on a Python/Go/Docker/static repo it doesn't fail, it confidently writes a
    // Node ecosystem config. The card must not render at all.
    for (const type of ['python', 'go', 'docker', 'static']) {
      // Each iteration renders its own wizard — tear the previous one down so a
      // stale card from an earlier type can't satisfy (or defeat) the query.
      cleanup();
      emit.mockClear();
      for (const key of Object.keys(handlers)) delete handlers[key];

      await detectApp({ type, name: 'Example App' });

      expect(screen.queryByRole('button', { name: 'Standardize PM2 config' })).toBeNull();
      expect(standardizeEmits()).toHaveLength(0);
    }
  });

  it('explains why a non-Node repo gets no standardize card', async () => {
    await detectApp({ type: 'python', name: 'Example App' });

    expect(screen.getByText(/not a Node\.js project/)).toBeInTheDocument();
  });

  it('still offers standardization for an app whose type detection could not name', async () => {
    // `unknown` is the persisted type of every app imported before non-Node
    // classification existed — most of them are Node apps.
    await detectApp({ type: 'unknown', name: 'Example App' });

    expect(screen.getByRole('button', { name: 'Standardize PM2 config' })).toBeEnabled();
  });

  it('disables the action when no LLM provider is configured', async () => {
    const api = await import('../services/apiProviders.js');
    api.getActiveProvider.mockResolvedValueOnce(null);

    await detectApp();

    expect(screen.getByRole('button', { name: 'Standardize PM2 config' })).toBeDisabled();
    expect(screen.getByText(/Needs an LLM provider/)).toBeInTheDocument();
  });
});

describe('CreateApp — overwriteEcosystem opt-in and preserved-file feedback', () => {
  beforeEach(() => {
    emit.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  it('sends overwriteEcosystem when the user ticks the checkbox', async () => {
    const user = userEvent.setup();
    await detectApp();
    const box = screen.getByRole('checkbox', { name: /Overwrite existing custom ecosystem config/ });
    expect(box).not.toBeChecked();
    await user.click(box);
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    expect(standardizeEmits()).toEqual([
      ['standardize:start', { repoPath: '/srv/example-app', providerId: 'provider-1', overwriteEcosystem: true }]
    ]);
  });

  it('reports a preserved config instead of claiming a rewrite, and re-runs with overwrite on request', async () => {
    const user = userEvent.setup();
    await detectApp();
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    await act(async () => {
      handlers['standardize:complete']({ success: true, result: { filesModified: [], filesPreserved: ['ecosystem.config.cjs'] } });
    });
    expect(screen.queryByText('PM2 Config Standardized')).toBeNull();
    expect(screen.getByText(/Preserved: ecosystem\.config\.cjs/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Overwrite and regenerate' }));
    expect(standardizeEmits()[1]).toEqual(
      ['standardize:start', { repoPath: '/srv/example-app', providerId: 'provider-1', overwriteEcosystem: true }]
    );
  });

  it('keeps the success banner when files were written', async () => {
    const user = userEvent.setup();
    await detectApp();
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    await act(async () => {
      handlers['standardize:complete']({ success: true, result: { filesModified: ['ecosystem.config.cjs'] } });
    });
    expect(screen.getByText('PM2 Config Standardized')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Overwrite and regenerate' })).toBeNull();
  });
});

describe('CreateApp — standardization when the socket drops', () => {
  beforeEach(() => {
    emit.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  it('settles a running standardization with a retry message when the socket disconnects', async () => {
    const user = userEvent.setup();
    await detectApp();
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    // Spinner state: the action is replaced by the progress rows.
    expect(screen.queryByRole('button', { name: 'Standardize PM2 config' })).toBeNull();

    // The terminal frame is lost with the old socket id; only the disconnect arrives.
    await act(async () => { handlers.disconnect('transport close'); });

    expect(screen.getByText("Connection lost during standardization; it may still finish on the server. Wait for it to finish, then check the app's ecosystem.config.cjs or run Standardize again.")).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Standardize PM2 config' })).toBeEnabled();

    // Re-running starts a fresh attempt and clears the message.
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    expect(standardizeEmits()).toHaveLength(2);
    expect(screen.queryByText(/Connection lost during standardization/)).toBeNull();
  });

  it('does not raise the message for a disconnect when no standardization is running', async () => {
    await detectApp();
    await act(async () => { handlers.disconnect('transport close'); });
    expect(screen.queryByText(/Connection lost during standardization/)).toBeNull();
  });

  it('does not overwrite a finished standardization on a later disconnect', async () => {
    const user = userEvent.setup();
    await detectApp();
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    await act(async () => {
      handlers['standardize:complete']({ success: true, result: { filesModified: ['ecosystem.config.cjs'] } });
    });
    await act(async () => { handlers.disconnect('transport close'); });
    expect(screen.queryByText(/Connection lost during standardization/)).toBeNull();
  });
});

describe('CreateApp — detection when the socket drops', () => {
  beforeEach(() => {
    emit.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  it('clears Detecting and asks for a re-run when the socket disconnects mid-detection', async () => {
    render(<MemoryRouter><CreateApp /></MemoryRouter>);
    await act(async () => {});
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Import' }));
    expect(screen.getByRole('button', { name: 'Detecting...' })).toBeDisabled();

    await act(async () => { handlers.disconnect('transport close'); });

    expect(screen.getByText('Connection lost during detection. Run Import again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Import' })).toBeEnabled();
  });

  it('does not raise the message for a disconnect when no detection is running', async () => {
    await detectApp();
    await act(async () => { handlers.disconnect('transport close'); });
    expect(screen.queryByText(/Connection lost during detection/)).toBeNull();
  });
});

describe('CreateApp — success confirmation and navigation', () => {
  beforeEach(() => {
    for (const key of Object.keys(handlers)) delete handlers[key];
    toast.success.mockClear();
  });

  const renderAtNewApp = () => render(
    <MemoryRouter initialEntries={['/apps/new']}>
      <Routes>
        <Route path="/apps/new" element={<CreateApp />} />
        <Route path="/apps/:id" element={<p>App detail page</p>} />
        <Route path="/apps" element={<p>App list page</p>} />
      </Routes>
    </MemoryRouter>
  );

  it('confirms the added app by name and opens its page using the created id', async () => {
    createApp.mockResolvedValueOnce({ id: 'example-app-id', name: 'Example App' });
    renderAtNewApp();
    await act(async () => {});
    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Example App' } });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Save App' }));

    expect(await screen.findByText('App detail page')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Added Example App');
  });

  it('falls back to the typed name and the app list when the response carries no id', async () => {
    createApp.mockResolvedValueOnce({});
    renderAtNewApp();
    await act(async () => {});
    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Typed Name' } });
    });
    await userEvent.click(screen.getByRole('button', { name: 'Save App' }));

    expect(await screen.findByText('App list page')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Added Typed Name');
  });
});

describe('CreateApp — description submission', () => {
  beforeEach(() => {
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  const submitWith = async (text) => {
    createApp.mockClear();
    const user = userEvent.setup();
    await detectApp();
    const field = screen.getByLabelText('Description');
    await user.clear(field);
    if (text) await user.type(field, text);
    await user.click(screen.getByRole('button', { name: 'Save App' }));
    return createApp.mock.calls[0][0];
  };

  it('sends the description trimmed', async () => {
    const data = await submitWith('  A brief note  ');
    expect(data.description).toBe('A brief note');
  });

  it('omits the description when blank', async () => {
    const data = await submitWith('   ');
    expect(data.description).toBeUndefined();
  });
});

it('retries failed app setup reads inline', async () => {
  getDirectories.mockRejectedValueOnce(new Error('Directory unavailable'));
  render(<MemoryRouter><CreateApp /></MemoryRouter>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load app setup defaults');
  expect(getDirectories).toHaveBeenLastCalledWith(undefined, { silent: true });
  await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByDisplayValue('/srv/example-app')).toBeInTheDocument();
});

it('reports a rejected save once on the form', async () => {
  createApp.mockRejectedValueOnce(new Error('Could not save example app'));
  await detectApp();
  await userEvent.click(screen.getByRole('button', { name: 'Save App' }));
  expect(await screen.findAllByText('Could not save example app')).toHaveLength(1);
  expect(createApp).toHaveBeenLastCalledWith(expect.any(Object), { silent: true });
});

describe('CreateApp — detected PM2 metadata is saved with the app', () => {
  const pm2Result = {
    type: 'single-node-server',
    name: 'Example App',
    pm2Home: '/srv/example-app/.pm2',
    processes: [{ name: 'example-app-api', apiPort: 5010 }]
  };

  beforeEach(() => {
    createApp.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
  });

  const saveApp = async (user) => {
    await user.click(screen.getByRole('button', { name: 'Save App' }));
    return createApp.mock.calls.at(-1)[0];
  };

  it('sends the detected pm2Home and processes for a PM2 app', async () => {
    const user = userEvent.setup();
    await detectApp(pm2Result);

    const data = await saveApp(user);
    expect(data.pm2Home).toBe('/srv/example-app/.pm2');
    expect(data.processes).toEqual(pm2Result.processes);
  });

  const detectedConfig = {
    uiPort: 5000,
    devUiPort: 5173,
    apiPort: 5010,
    pm2ProcessNames: ['example-app-api'],
    pm2Home: pm2Result.pm2Home,
    processes: pm2Result.processes,
  };
  const writtenConfig = {
    uiPort: 5570,
    devUiPort: 5571,
    apiPort: 5570,
    pm2ProcessNames: ['standardized-api', 'standardized-web'],
    pm2Home: '/srv/example-app/.pm2-standardized',
    processes: [
      { name: 'standardized-api', ports: { api: 5570 } },
      { name: 'standardized-web', ports: { devUi: 5571 } },
    ],
  };

  it.each([
    ['written', { filesModified: ['ecosystem.config.cjs'], ...writtenConfig }, writtenConfig],
    ['preserved', { filesModified: [], filesPreserved: ['ecosystem.config.cjs'], ...writtenConfig }, detectedConfig],
  ])('saves the correct PM2 metadata when the ecosystem file is %s', async (_variant, result, expected) => {
    const user = userEvent.setup();
    await detectApp({ ...pm2Result, ...detectedConfig });
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    expect(screen.getByRole('button', { name: 'Save App' })).toBeDisabled();

    await act(async () => { handlers['standardize:complete']({ success: true, result }); });

    expect(screen.getByLabelText('UI Port', { exact: true })).toHaveValue(expected.uiPort);
    expect(screen.getByLabelText('Dev UI Port')).toHaveValue(expected.devUiPort);
    expect(screen.getByLabelText('API Port')).toHaveValue(expected.apiPort);
    expect(screen.getByLabelText(/Background Process Names/)).toHaveValue(expected.pm2ProcessNames.join(', '));
    expect(await saveApp(user)).toEqual(expect.objectContaining(expected));
  });

  it('clears stale ports and PM2 home when the written config omits them', async () => {
    const user = userEvent.setup();
    await detectApp({ ...pm2Result, ...detectedConfig });
    await user.click(screen.getByRole('button', { name: 'Standardize PM2 config' }));
    await act(async () => {
      handlers['standardize:complete']({
        success: true,
        result: {
          filesModified: ['ecosystem.config.cjs'],
          processes: [{ name: 'worker' }],
          pm2ProcessNames: ['worker'],
          uiPort: null,
          devUiPort: null,
          apiPort: null,
          pm2Home: null,
        },
      });
    });

    const data = await saveApp(user);
    expect(data).toMatchObject({
      uiPort: null, devUiPort: null, apiPort: null,
      processes: [{ name: 'worker' }], pm2ProcessNames: ['worker'],
    });
    expect(data).not.toHaveProperty('pm2Home');
  });

  it('omits pm2Home and processes for app types PortOS never runs under PM2', async () => {
    const user = userEvent.setup();
    await detectApp({ ...pm2Result, type: 'ios-native' });

    const data = await saveApp(user);
    expect(data).not.toHaveProperty('pm2Home');
    expect(data).not.toHaveProperty('processes');
  });

  it('clears detected metadata and the update command on Reset', async () => {
    const user = userEvent.setup();
    await detectApp(pm2Result);
    await user.type(screen.getByLabelText('Update Command'), 'npm run update');
    await user.click(screen.getByRole('button', { name: 'Reset' }));

    // Re-detect without PM2 metadata so the save reflects only what Reset left behind.
    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Example App' } });
    });
    const data = await saveApp(user);
    expect(data).not.toHaveProperty('pm2Home');
    expect(data).not.toHaveProperty('processes');
    expect(data.updateCommand).toBeUndefined();
  });

  it('clears detected metadata and the update command when the Project Directory changes', async () => {
    const user = userEvent.setup();
    await detectApp(pm2Result);
    await user.type(screen.getByLabelText('Update Command'), 'npm run update');
    await user.type(screen.getByLabelText('Project Directory'), '/other');

    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Example App' } });
    });
    const data = await saveApp(user);
    expect(data).not.toHaveProperty('pm2Home');
    expect(data).not.toHaveProperty('processes');
    expect(data.updateCommand).toBeUndefined();
  });
});

describe('CreateApp — opt-in agent project setup after saving', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    emit.mockClear();
    for (const key of Object.keys(handlers)) delete handlers[key];
    createApp.mockResolvedValue({ id: 'app-42', name: 'Example App' });
    setupAppProject.mockResolvedValue({ success: true, task: { id: 'task-setup-7' } });
  });

  it('keeps project setup opt-in and off by default', async () => {
    const user = userEvent.setup();
    await detectApp();

    const checkbox = screen.getByLabelText(/Run agent project setup after saving/);
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByLabelText('Setup notes (optional)')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Save App' }));
    expect(createApp).toHaveBeenCalledTimes(1);
    expect(setupAppProject).not.toHaveBeenCalled();
  });

  it('saves the app, queues project setup, and navigates to the queued CoS task', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/apps/create']}>
        <Routes>
          <Route path="/apps/create" element={<CreateApp />} />
          <Route path="/cos/tasks" element={<div data-testid="cos-tasks-page">CoS Tasks</div>} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});
    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Example App' } });
    });

    await user.click(screen.getByLabelText(/Run agent project setup after saving/));
    await user.type(screen.getByLabelText('Setup notes (optional)'), 'No external keys');
    expect(screen.getByLabelText('Start and verify after setup')).toBeChecked();

    await user.click(screen.getByRole('button', { name: 'Save App' }));

    expect(createApp).toHaveBeenCalledTimes(1);
    expect(setupAppProject).toHaveBeenCalledWith(
      'app-42',
      { notes: 'No external keys', startAfterSetup: true },
      { silent: true },
    );
    expect(toast.success).toHaveBeenCalledWith('Added Example App and queued project setup');
    expect(await screen.findByTestId('cos-tasks-page')).toBeInTheDocument();
  });

  it('keeps the saved app and navigates to its Overview tab if queueing setup fails', async () => {
    const user = userEvent.setup();
    setupAppProject.mockRejectedValueOnce(new Error('Setup already running'));

    render(
      <MemoryRouter initialEntries={['/apps/create']}>
        <Routes>
          <Route path="/apps/create" element={<CreateApp />} />
          <Route path="/apps/:id" element={<div data-testid="app-detail-page">App Detail</div>} />
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {});
    await act(async () => {
      handlers['detect:complete']({ success: true, result: { type: 'single-node-server', name: 'Example App' } });
    });

    await user.click(screen.getByLabelText(/Run agent project setup after saving/));
    await user.click(screen.getByRole('button', { name: 'Save App' }));

    expect(createApp).toHaveBeenCalledTimes(1);
    expect(setupAppProject).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      'Saved Example App, but failed to queue project setup: Setup already running. You can retry from the Overview tab.',
    );
    expect(await screen.findByTestId('app-detail-page')).toBeInTheDocument();
  });
});

import { useContext, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from '../lib/router/index.js';
import { RECENT_KEY } from '../lib/navWorkingSet.js';
import { CMD_K_SEARCH_OPEN_EVENT } from '../hooks/useCmdKSearch.js';
import { FocusTrapParent } from '../hooks/useFocusTrap.js';
import { NAV_COMMANDS_WITH_SEARCH } from '../../../server/lib/navSearchMetadata.js';

const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock('../lib/clipboard.js', () => ({ copyToClipboard }));

const getPaletteManifest = vi.fn();
const getAuthStatus = vi.fn();
const logoutWithPassword = vi.fn();
const getCosStatus = vi.fn();
const pauseCos = vi.fn();
const resumeCos = vi.fn();
const getInstanceFeatures = vi.fn();
const getDashboardLayouts = vi.fn();
const search = vi.fn(() => Promise.resolve({ sources: [] }));
const listCatalogIngredients = vi.fn(() => Promise.resolve({ items: [] }));
const runPaletteAction = vi.fn(() => Promise.resolve({ ok: true }));
const toast = vi.hoisted(() => {
  const mock = vi.fn();
  mock.success = vi.fn();
  mock.error = vi.fn();
  return mock;
});

vi.mock('../services/apiCore.js', async (original) => ({
  ...await original(),
  search: (...args) => search(...args),
}));
vi.mock('../services/apiAuth.js', () => ({
  getAuthStatus: (...args) => getAuthStatus(...args),
  logoutWithPassword: (...args) => logoutWithPassword(...args),
}));
vi.mock('../services/apiAgents.js', () => ({
  getCosStatus: (...args) => getCosStatus(...args),
  pauseCos: (...args) => pauseCos(...args),
  resumeCos: (...args) => resumeCos(...args),
}));
vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));
vi.mock('../services/apiAppShell.js', () => ({
  getPaletteManifest: (...args) => getPaletteManifest(...args),
  runPaletteAction: (...args) => runPaletteAction(...args),
  getInstanceFeatures: (...args) => getInstanceFeatures(...args),
  getSettings: vi.fn().mockResolvedValue({}),
  updateSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../services/apiDashboard.js', () => ({
  getDashboardLayouts: (...args) => getDashboardLayouts(...args),
  setActiveDashboardLayout: vi.fn(() => Promise.resolve()),
}));
vi.mock('../services/apiCatalog.js', () => ({ listCatalogIngredients: (...args) => listCatalogIngredients(...args) }));

vi.mock('./ui/Toast', () => ({ default: toast }));
vi.mock('../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}) }));

const themePickerParent = vi.fn();
vi.mock('./ThemePickerPanel.jsx', async (original) => {
  const { default: ThemePickerPanel } = await original();
  return {
    default: function ThemePickerWithFocusParent() {
      themePickerParent(useContext(FocusTrapParent)?.current);
      return <ThemePickerPanel />;
    },
  };
});

import { __resetInstanceFeatureCache } from '../hooks/useInstanceFeatures.js';
import { ThemeProvider } from './ThemeContext.jsx';
import SidebarContext from './SidebarContext.jsx';
import CmdKSearch from './CmdKSearch.jsx';
import Drawer from './Drawer.jsx';
import MediaLightbox from './media/MediaLightbox.jsx';
import Modal from './ui/Modal.jsx';

const NAV = [
  { id: 'nav.dashboard', path: '/', label: 'Dashboard', section: 'Home', aliases: [], keywords: [] },
  { id: 'nav.apps', path: '/apps', label: 'Apps', section: 'System', aliases: [], keywords: [] },
  { id: 'nav.brain.inbox', path: '/brain/inbox', label: 'Brain Inbox', section: 'Brain', aliases: [], keywords: [] },
  { id: 'nav.goals', path: '/goals', label: 'Goals', section: 'Life', aliases: [], keywords: [] },
  { id: 'nav.current', path: '/current', label: 'Current Page', section: 'Test', aliases: [], keywords: [] },
  // Gated on an optional instance feature — present in the manifest, hidden by
  // the palette whenever that feature is off.
  { id: 'nav.devtools.jira', path: '/devtools/jira', label: 'JIRA', section: 'Dev Tools', feature: 'jira', aliases: ['jira'], keywords: [] },
];

const FEATURES_ON = [{ id: 'jira', label: 'JIRA', enabled: true }];
const FEATURES_OFF = [{ id: 'jira', label: 'JIRA', enabled: false }];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function RouteChanger() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate('/music-video/project-b/setup')}>Open project B</button>;
}

beforeEach(() => {
  // The feature list is cached at module scope and shared with the sidebar.
  __resetInstanceFeatureCache();
  getInstanceFeatures.mockResolvedValue({ features: FEATURES_ON });
  getPaletteManifest.mockResolvedValue({ nav: NAV, actions: [] });
  getAuthStatus.mockReset().mockResolvedValue({ enabled: false });
  getCosStatus.mockReset().mockResolvedValue({ running: true, paused: false });
  logoutWithPassword.mockReset().mockResolvedValue({ ok: true });
  pauseCos.mockReset().mockResolvedValue({ success: true });
  resumeCos.mockReset().mockResolvedValue({ success: true });
  getDashboardLayouts.mockResolvedValue({ layouts: [] });
  search.mockReset();
  search.mockResolvedValue({ sources: [] });
  listCatalogIngredients.mockReset();
  listCatalogIngredients.mockResolvedValue({ items: [] });
  runPaletteAction.mockReset();
  runPaletteAction.mockResolvedValue({ ok: true });
  copyToClipboard.mockClear();
  themePickerParent.mockClear();
  toast.mockReset();
  toast.success.mockReset();
  toast.error.mockReset();
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

const BRAIN_CAPTURE = {
  id: 'brain_capture',
  label: 'Capture to Brain',
  section: 'Brain',
  description: 'Capture a thought',
  aliases: [],
  keywords: [],
  parameters: {
    type: 'object',
    required: ['text'],
    properties: { text: { type: 'string' } },
  },
};

const renderBrainCapturePalette = async () => {
  getPaletteManifest.mockResolvedValue({ nav: [], actions: [BRAIN_CAPTURE] });
  render(
    <MemoryRouter>
      <CmdKSearch />
    </MemoryRouter>,
  );
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  return screen.findByRole('dialog', { name: 'Command palette' });
};

describe('CmdKSearch inline Brain capture', () => {
  it('enters capture mode by mouse with a focused dedicated input', async () => {
    await renderBrainCapturePalette();

    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));

    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('placeholder', 'Thought or URL…');
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
  });

  it('does not submit while Enter is committing an IME composition', async () => {
    await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(input, { target: { value: '候補' } });

    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, keyCode: 229 });

    expect(runPaletteAction).not.toHaveBeenCalled();
    expect(input).toHaveValue('候補');
  });

  it('enters capture mode from the keyboard', async () => {
    await renderBrainCapturePalette();
    const input = screen.getByRole('combobox', { name: 'Command palette' });

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByRole('textbox', { name: 'Capture to Brain' })).toHaveFocus();
  });

  it('blocks blank drafts and submits trimmed text before closing on success', async () => {
    runPaletteAction.mockResolvedValue({ ok: true, result: { summary: 'Thought captured.' } });
    await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Capture thought' }));
    expect(runPaletteAction).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  Remember this idea  ' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(runPaletteAction).toHaveBeenCalledWith('brain_capture', { text: 'Remember this idea' }, { silent: true }));
    expect(runPaletteAction).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith('Thought captured.');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    expect(screen.getByRole('textbox', { name: 'Capture to Brain' })).toHaveValue('');
  });

  it('prevents duplicate submissions while capture is pending', async () => {
    let resolveCapture;
    runPaletteAction.mockImplementation(() => new Promise((resolve) => { resolveCapture = resolve; }));
    await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(input, { target: { value: 'One thought' } });

    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Capture thought' }));

    expect(runPaletteAction).toHaveBeenCalledTimes(1);
    await act(async () => { resolveCapture({ ok: true, result: { summary: 'Captured.' } }); });
  });

  it('keeps focus inside the dialog during a pending mouse submission', async () => {
    let resolveCapture;
    runPaletteAction.mockImplementation(() => new Promise((resolve) => { resolveCapture = resolve; }));
    await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(input, { target: { value: 'Mouse thought' } });
    const button = screen.getByRole('button', { name: 'Capture thought' });
    button.focus();

    fireEvent.click(button);

    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('readonly');
    await act(async () => { resolveCapture({ ok: true, result: { summary: 'Captured.' } }); });
  });

  it('keeps the full draft open after a failed request without a second error toast', async () => {
    runPaletteAction.mockRejectedValue(new Error('Capture failed'));
    await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    const input = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(input, { target: { value: '  Keep my spacing  ' } });

    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByRole('alert')).toHaveTextContent('Capture failed');
    expect(runPaletteAction).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    expect(input).toHaveValue('  Keep my spacing  ');
    expect(input).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('uses Escape to return to the prior query before closing the palette', async () => {
    await renderBrainCapturePalette();
    const searchInput = screen.getByRole('combobox', { name: 'Command palette' });
    fireEvent.change(searchInput, { target: { value: 'capture' } });
    fireEvent.keyDown(searchInput, { key: 'Enter' });
    const captureInput = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(captureInput, { target: { value: 'Draft thought' } });
    const leakedEscape = vi.fn();
    window.addEventListener('keydown', leakedEscape);

    fireEvent.keyDown(captureInput, { key: 'Escape' });
    window.removeEventListener('keydown', leakedEscape);

    expect(screen.getByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
    const restoredSearch = screen.getByRole('combobox', { name: 'Command palette' });
    expect(restoredSearch).toHaveValue('capture');
    expect(restoredSearch).toHaveFocus();
    expect(leakedEscape).not.toHaveBeenCalled();

    fireEvent.keyDown(restoredSearch, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('ignores an abandoned capture result and blocks a duplicate while it is running', async () => {
    let resolveCapture;
    runPaletteAction.mockImplementation(() => new Promise((resolve) => { resolveCapture = resolve; }));
    await renderBrainCapturePalette();
    const option = await screen.findByRole('option', { name: /Capture to Brain/ });
    fireEvent.click(option);
    const firstInput = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(firstInput, { target: { value: 'Pending thought' } });
    fireEvent.keyDown(firstInput, { key: 'Enter' });
    fireEvent.keyDown(firstInput, { key: 'Escape' });

    fireEvent.click(screen.getByRole('option', { name: /Capture to Brain/ }));
    const nextInput = screen.getByRole('textbox', { name: 'Capture to Brain' });
    fireEvent.change(nextInput, { target: { value: 'New thought' } });
    fireEvent.keyDown(nextInput, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('This action is still running.');
    expect(runPaletteAction).toHaveBeenCalledTimes(1);

    await act(async () => { resolveCapture({ ok: true, result: { summary: 'Captured.' } }); });

    expect(nextInput).toHaveValue('New thought');
    expect(nextInput).toHaveFocus();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('resets capture state when dismissed through the backdrop', async () => {
    const dialog = await renderBrainCapturePalette();
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Capture to Brain' }), { target: { value: 'Discard me' } });

    fireEvent.click(dialog.parentElement.querySelector('[aria-hidden="true"]'));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    expect(await screen.findByRole('combobox', { name: 'Command palette' })).toHaveValue('');
    fireEvent.click(await screen.findByRole('option', { name: /Capture to Brain/ }));
    expect(screen.getByRole('textbox', { name: 'Capture to Brain' })).toHaveValue('');
  });
});

const TIME_NOW = { id: 'time_now', label: 'What time is it' };
const TIMER_SET = {
  id: 'timer_set',
  label: 'Set a timer',
  parameters: {
    required: [],
    properties: {
      minutes: { type: 'number', minimum: 0, maximum: 60, description: 'Duration in minutes.' },
      seconds: { type: 'integer', minimum: 0 },
      label: { type: 'string' },
    },
  },
};
const LOG_WEIGHT = {
  id: 'meatspace_log_weight',
  label: 'Log weight',
  parameters: {
    required: ['weight'],
    properties: {
      weight: { type: 'number' },
      unit: { type: 'string', enum: ['lb', 'kg'] },
      date: { type: 'string' },
    },
  },
};
const PM2_RESTART = {
  id: 'pm2_restart',
  label: 'Restart a PM2 process',
  destructive: true,
  parameters: { required: ['name'], properties: { name: { type: 'string' } } },
};
const DAILY_LOG_APPEND = {
  id: 'daily_log_append',
  label: 'Append to daily log',
  parameters: { required: ['text'], properties: { text: { type: 'string' } } },
};

async function selectAction(item) {
  getPaletteManifest.mockResolvedValue({ nav: [], actions: [item] });
  render(<MemoryRouter><CmdKSearch /></MemoryRouter>);
  fireEvent.keyDown(document, { key: 'k', metaKey: true });
  const searchInput = screen.getByRole('combobox', { name: 'Command palette' });
  fireEvent.change(searchInput, { target: { value: item.label } });
  await screen.findByRole('option', { name: new RegExp(item.label) });
  await act(async () => { fireEvent.keyDown(searchInput, { key: 'Enter' }); });
  return searchInput;
}

describe('CmdKSearch action dispatch', () => {
  it('shows an inline request error and keeps the query when an action with no parameters rejects', async () => {
    runPaletteAction.mockRejectedValue(new Error('Could not get the time.'));
    const input = await selectAction(TIME_NOW);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not get the time.');
    expect(runPaletteAction).toHaveBeenCalledWith('time_now', {}, { silent: true });
    expect(input).toHaveValue(TIME_NOW.label);
    expect(input).toHaveFocus();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps a short read result visible until Done closes the palette', async () => {
    runPaletteAction.mockResolvedValue({ ok: true, result: { summary: 'It is noon.' } });
    await selectAction(TIME_NOW);
    expect(await screen.findByRole('region', { name: TIME_NOW.label })).toHaveTextContent('It is noon.');
    expect(toast.success).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders optional numeric inputs with schema constraints and submits a short mutation directly', async () => {
    runPaletteAction.mockResolvedValue({ ok: true, result: { summary: 'Timer set.' } });
    await selectAction(TIMER_SET);
    const minutes = screen.getByRole('spinbutton', { name: 'Minutes' });
    const seconds = screen.getByRole('spinbutton', { name: 'Seconds' });
    expect(minutes).toHaveFocus();
    expect(minutes).toHaveAccessibleDescription('Duration in minutes.');
    expect(minutes).toHaveAttribute('min', '0');
    expect(minutes).toHaveAttribute('max', '60');
    expect(minutes).toHaveAttribute('step', 'any');
    expect(seconds).toHaveAttribute('step', '1');
    expect(seconds).not.toBeRequired();
    expect(runPaletteAction).not.toHaveBeenCalled();

    fireEvent.change(minutes, { target: { value: '1.5' } });
    fireEvent.keyDown(minutes, { key: 'Enter' });

    expect(runPaletteAction).toHaveBeenCalledWith('timer_set', { minutes: 1.5 }, { silent: true });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Timer set.'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('supports Tab and Shift+Tab across required, enum and optional fields', async () => {
    const user = userEvent.setup();
    await selectAction(LOG_WEIGHT);
    const weight = screen.getByRole('spinbutton', { name: 'Weight' });
    const unit = screen.getByRole('combobox', { name: 'Unit' });
    expect(weight).toBeRequired();
    expect(weight).toHaveFocus();
    await user.tab();
    expect(unit).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('textbox', { name: 'Date' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(unit).toHaveFocus();
    await user.selectOptions(unit, screen.getByRole('option', { name: 'kg' }));
    fireEvent.change(weight, { target: { value: '72.5' } });
    await user.click(screen.getByRole('button', { name: 'Run' }));
    expect(runPaletteAction).toHaveBeenCalledWith('meatspace_log_weight', { weight: 72.5, unit: 'kg' }, { silent: true });
  });

  it('serializes checked optional and unchecked required booleans', async () => {
    const user = userEvent.setup();
    const action = {
      id: 'example_action',
      label: 'Example action',
      parameters: {
        required: ['enabled'],
        properties: { enabled: { type: 'boolean' }, includeDetails: { type: 'boolean' }, save: { type: 'boolean' } },
      },
    };
    await selectAction(action);
    await user.click(screen.getByRole('checkbox', { name: 'Include Details' }));
    await user.click(screen.getByRole('button', { name: 'Run' }));
    expect(runPaletteAction).toHaveBeenCalledWith('example_action', { enabled: false, includeDetails: true }, { silent: true });
  });

  it('requires a separate confirmation and invalidates it when the process name changes', async () => {
    const user = userEvent.setup();
    await selectAction(PM2_RESTART);
    const name = screen.getByRole('textbox', { name: 'Name' });
    fireEvent.change(name, { target: { value: 'example-app' } });
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Confirm restart' })).toBeInTheDocument();

    await user.keyboard('{Enter}');
    expect(runPaletteAction).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: 'another-app' } });
    expect(screen.queryByRole('button', { name: 'Confirm restart' })).not.toBeInTheDocument();
    await user.tab();
    const run = screen.getByRole('button', { name: 'Run' });
    expect(run).toHaveFocus();
    await user.keyboard('{Enter}');
    const confirm = screen.getByRole('button', { name: 'Confirm restart' });
    expect(confirm).toHaveFocus();
    fireEvent.keyDown(confirm, { key: 'Enter', repeat: true });
    expect(runPaletteAction).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    expect(runPaletteAction).toHaveBeenCalledExactlyOnceWith('pm2_restart', { name: 'another-app' }, { silent: true });
  });

  it('preserves exact multiline input after an API failure and retries with Ctrl+Enter', async () => {
    const user = userEvent.setup();
    runPaletteAction.mockRejectedValueOnce(new Error('Unable to append.'))
      .mockResolvedValueOnce({ ok: true, result: { summary: 'Added to daily log.' } });
    await selectAction(DAILY_LOG_APPEND);
    const field = screen.getByRole('textbox', { name: 'Text' });
    await user.keyboard('  First line{Enter}Second line  ');
    expect(field).toHaveValue('  First line\nSecond line  ');
    fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true, isComposing: true, keyCode: 229 });
    expect(runPaletteAction).not.toHaveBeenCalled();

    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to append.');
    expect(field).toHaveValue('  First line\nSecond line  ');
    expect(field).toHaveFocus();
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(runPaletteAction).toHaveBeenNthCalledWith(2, 'daily_log_append', { text: '  First line\nSecond line  ' }, { silent: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it.each(['First line\nSecond line', 'x'.repeat(121)])('keeps a detailed mutation result visible and copies it exactly', async (summary) => {
    runPaletteAction.mockResolvedValue({ ok: true, result: { summary } });
    await selectAction(DAILY_LOG_APPEND);
    fireEvent.change(screen.getByRole('textbox', { name: 'Text' }), { target: { value: 'Example note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    const result = await screen.findByRole('region', { name: DAILY_LOG_APPEND.label });
    expect(result.textContent).toBe(summary);
    expect(result).toHaveFocus();
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyToClipboard).toHaveBeenCalledWith(summary, 'Result copied');
    fireEvent.keyDown(result, { key: 'Escape' });
    const searchInput = screen.getByRole('combobox', { name: 'Command palette' });
    expect(searchInput).toHaveFocus();
    expect(searchInput).toHaveValue(DAILY_LOG_APPEND.label);
  });

  it('includes the response content when a read summary only describes the result', async () => {
    const action = { id: 'daily_log_read', label: 'Read daily log' };
    runPaletteAction.mockResolvedValue({ ok: true, result: { summary: 'Daily log (2 segments).', content: 'Entry one.\nEntry two.' } });
    await selectAction(action);

    const result = await screen.findByRole('region', { name: action.label });
    expect(result.textContent).toBe('Daily log (2 segments).\n\nEntry one.\nEntry two.');
    fireEvent.click(screen.getByRole('button', { name: 'Back (Esc)' }));
    expect(screen.getByRole('combobox', { name: 'Command palette' })).toHaveFocus();
  });
});

describe('CmdKSearch dialog accessibility', () => {
  it('closes the palette from the header button', async () => {
    render(<MemoryRouter><CmdKSearch /></MemoryRouter>);
    fireEvent.keyDown(document, { key: 'k', metaKey: true });

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close command palette' }));

    expect(dialog).not.toBeInTheDocument();
  });

  it('keeps the active option stable through filtering and executes the indicated destination', async () => {
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
        <LocationProbe />
      </MemoryRouter>,
    );
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    const listbox = screen.getByRole('listbox', { name: 'Command palette results' });
    await screen.findByRole('option', { name: /Brain Inbox/ });
    expect(input).toHaveAttribute('aria-controls', listbox.id);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    const options = within(listbox).getAllByRole('option');
    expect(new Set(options.map((option) => option.id)).size).toBe(options.length);
    expect(options.every((option) => option.id)).toBe(true);
    expect(input).toHaveAttribute('aria-activedescendant', options[0].id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id);
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveFocus();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveAttribute('aria-activedescendant', options[0].id);

    const brainId = screen.getByRole('option', { name: /Brain Inbox/ }).id;
    fireEvent.change(input, { target: { value: 'brain' } });
    expect(input).toHaveAttribute('aria-activedescendant', brainId);
    fireEvent.change(input, { target: { value: 'zzzzzz' } });
    expect(input).not.toHaveAttribute('aria-activedescendant');
    fireEvent.change(input, { target: { value: 'brain' } });
    expect(input).toHaveAttribute('aria-activedescendant', brainId);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('location')).toHaveTextContent('/brain/inbox');
  });

  it.each([
    ['writersRoom', 'Writers Room', 'PenLine', 'pen-line', '/writers-room/works/work-1'],
    ['universes', 'Universes', 'Globe', 'globe', '/universes/u1'],
    ['pipeline', 'Series Pipeline', 'Layers', 'layers', '/pipeline/series/s1'],
    ['pipelineIssues', 'Pipeline Issues', 'Ticket', 'ticket', '/pipeline/issues/iss-1/concept'],
    ['tracks', 'Tracks', 'Music', 'music', '/music/tracks/t1'],
    ['codeAnimationFilms', 'Code Animation Films', 'FileCode2', 'file-code-corner', '/code-animation/production/films/f1/shots'],
    ['worldProjects', 'World Builder', 'Boxes', 'boxes', '/world-builder/world-1'],
    ['goals', 'Goals', 'Target', 'target', '/goals/list/g1'],
    ['tribe', 'Tribe', 'Users', 'users', '/tribe?person=p1'],
    ['notes', 'Vault Notes', 'BookOpen', 'book-open', '/wiki/browse?vault=v1&note=wiki%2Fa.md'],
  ])('renders and keyboard-opens a %s result', async (id, label, icon, iconClass, url) => {
    search.mockResolvedValue({ sources: [
      { id: 'apps', label: 'Apps', icon: 'Package', results: [{ id: 'app', title: 'Separate match', url: '/apps' }] },
      { id, label, icon, results: [{ id: 'record', title: 'Example match', url }] },
    ] });
    vi.useFakeTimers();
    try {
      render(<MemoryRouter><CmdKSearch /><LocationProbe /></MemoryRouter>);
      await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }); });
      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'zz' } });
      // Settle both debounced requests before moving the active option.
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      const group = screen.getByRole('group', { name: label });
      const listbox = screen.getByRole('listbox');
      const option = within(group).getByRole('option', { name: 'Example match' });
      expect(listbox).toContainElement(group);
      expect(group.querySelector(`svg.lucide-${iconClass}`)).toHaveAttribute('aria-hidden', 'true');
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(input).toHaveAttribute('aria-activedescendant', option.id);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.getByTestId('location').textContent).toBe(url);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears hidden search selections during loading and owns expanded results without owning buttons', async () => {
    const source = (title) => ({
      id: 'brain', label: 'Brain', icon: 'Brain',
      results: Array.from({ length: 4 }, (_, i) => ({ id: String(i), title: title + i, url: '/brain/' + title })),
    });
    search.mockResolvedValueOnce({ sources: [source('First')] })
      .mockResolvedValueOnce({ sources: [source('Next')] });
    render(<MemoryRouter><CmdKSearch /></MemoryRouter>);
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }); });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'zz' } });
    const first = await screen.findByRole('option', { name: 'First0' });
    expect(input).toHaveAttribute('aria-activedescendant', first.id);
    const listbox = screen.getByRole('listbox');
    expect(within(listbox).queryByRole('button')).not.toBeInTheDocument();
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Show 1 more from Brain' }).focus();
    await user.keyboard('[Enter]');
    expect(input).toHaveFocus();
    const expanded = within(listbox).getAllByRole('option');
    expect(expanded).toHaveLength(4);
    expect(new Set(expanded.map((option) => option.id)).size).toBe(4);
    expect(screen.getByRole('option', { name: 'First0' }).id).toBe(first.id);
    fireEvent.change(input, { target: { value: 'yy' } });
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    const next = await screen.findByRole('option', { name: 'Next0' });
    expect(input).toHaveAttribute('aria-activedescendant', next.id);
    expect(document.getElementById(first.id)).toBeNull();
    expect(input).toHaveFocus();
  });

  it('traps focus inside the modal and restores it to the opener on close', async () => {
    render(
      <MemoryRouter>
        <button type="button">Open palette shortcut</button>
        <CmdKSearch />
      </MemoryRouter>,
    );

    const opener = screen.getByRole('button', { name: 'Open palette shortcut' });
    opener.focus();
    fireEvent.keyDown(document, { key: 'k', metaKey: true });

    const dialog = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const input = within(dialog).getByRole('combobox', { name: 'Command palette' });
    expect(input).toHaveFocus();

    const close = within(dialog).getByRole('button', { name: 'Close command palette' });
    const user = userEvent.setup();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
    await user.tab();
    expect(input).toHaveFocus();

    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('isolates the underlying Drawer and closes only the palette on the first Escape from the body', async () => {
    const user = userEvent.setup();
    const Harness = () => {
      const [open, setOpen] = useState(true);
      return (
        <MemoryRouter>
          <Drawer open={open} onClose={() => setOpen(false)} title="Settings">
            <button type="button">Drawer control</button>
          </Drawer>
          <CmdKSearch />
        </MemoryRouter>
      );
    };
    render(<Harness />);
    const control = screen.getByRole('button', { name: 'Drawer control' });
    control.focus();
    await user.keyboard('{Meta>}k{/Meta}');
    const palette = await screen.findByRole('dialog', { name: 'Command palette' });
    expect(control.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('dialog', { name: 'Settings' })).toBeNull();
    control.focus();
    expect(palette).toContainElement(document.activeElement);
    document.activeElement.blur();
    expect(document.body).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(control).toHaveFocus();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Settings' })).not.toBeInTheDocument());
  });

  it('traps Tab above a high-priority Modal and restores focus after Escape', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Modal open highPriority onClose={onClose} ariaLabel="Confirmation">
          <button type="button">Confirm action</button>
        </Modal>
        <CmdKSearch />
      </MemoryRouter>,
    );
    const control = screen.getByRole('button', { name: 'Confirm action' });
    expect(control).toHaveFocus();
    await user.keyboard('{Meta>}k{/Meta}');
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    expect(input).toHaveFocus();

    await user.tab();
    expect(screen.getByRole('button', { name: 'Close command palette' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(input).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(control).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('shields the MediaLightbox window listener until the palette closes', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    const item = { kind: 'image', key: 'image:frame.png', filename: 'frame.png', previewUrl: '/data/images/frame.png' };
    render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={onClose} />
        <CmdKSearch />
      </MemoryRouter>,
    );
    await user.keyboard('{Meta>}k{/Meta}');
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    expect(input).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('opens when the shared command-palette event is dispatched', async () => {
    render(
      <MemoryRouter>
        <CmdKSearch />
      </MemoryRouter>,
    );

    act(() => document.dispatchEvent(new Event(CMD_K_SEARCH_OPEN_EVENT)));

    expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeInTheDocument();
  });
});

describe('CmdKSearch recent destinations', () => {
  it('uses the current project route after the mounted palette is reopened', async () => {
    getPaletteManifest.mockResolvedValue({ actions: [] });
    render(
      <MemoryRouter initialEntries={['/']}>
        <CmdKSearch />
        <RouteChanger />
        <LocationProbe />
      </MemoryRouter>,
    );

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    fireEvent.keyDown(await screen.findByRole('combobox', { name: 'Command palette' }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Command palette' })).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Open project B' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/music-video/project-b/setup');
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    fireEvent.change(input, { target: { value: 'produce' } });
    fireEvent.click(await screen.findByRole('option', { name: /Music Video.*Produce/i }));

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music-video/project-b/produce'));
  });

  it('leads with shared nav history, resolves deep links, and fills with non-duplicate defaults', async () => {
    localStorage.setItem(RECENT_KEY, JSON.stringify([
      '/current',
      '/apps/example-app',
      '/brain/inbox',
      '/stale-route',
    ]));

    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
        <LocationProbe />
      </MemoryRouter>,
    );

    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    await screen.findByText('Recent destinations');
    await act(async () => {});

    const options = screen.getAllByRole('option');
    expect(within(options[0]).getByText('Apps')).toBeInTheDocument();
    expect(within(options[0]).getByText(/\/apps\/example-app/)).toBeInTheDocument();
    expect(within(options[1]).getByText('Brain Inbox')).toBeInTheDocument();
    expect(screen.getAllByText('Brain Inbox')).toHaveLength(1);
    expect(screen.queryByText('Current Page')).not.toBeInTheDocument();
    expect(screen.getByText('Dashboard')).toBeInTheDocument();

    fireEvent.click(options[0]);
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/apps/example-app'));
  });
});

// The manifest ships gated entries tagged rather than filtered, so the palette
// has to apply the gate itself — filtering server-side would leave ⌘K offering
// hidden pages until a reload, because it fetches the manifest once per session.
describe('CmdKSearch instance feature gating', () => {
  const openAndSearch = async (query) => {
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
        <LocationProbe />
      </MemoryRouter>,
    );
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    fireEvent.change(input, { target: { value: query } });
    await act(async () => {});
  };

  it('offers a gated page while its feature is on', async () => {
    await openAndSearch('jira');
    expect(screen.getByText('JIRA')).toBeInTheDocument();
  });

  it('hides a gated page when its feature is off', async () => {
    getInstanceFeatures.mockResolvedValue({ features: FEATURES_OFF });

    await openAndSearch('jira');
    expect(screen.queryByText('JIRA')).not.toBeInTheDocument();
  });

  it('shows gated pages when the feature list cannot be read', async () => {
    getInstanceFeatures.mockRejectedValue(new Error('offline'));

    await openAndSearch('jira');
    expect(screen.getByText('JIRA')).toBeInTheDocument();
  });
});

describe('CmdKSearch global search staleness', () => {
  it('does not let a slow older-query response overwrite the newer query results', async () => {
    vi.useFakeTimers();

    // First (stale) query resolves late; second (current) query resolves fast.
    let resolveStale;
    const stalePromise = new Promise((res) => { resolveStale = res; });
    search
      .mockImplementationOnce(() => stalePromise)
      .mockImplementationOnce(() => Promise.resolve({
        sources: [{ id: 'brain', label: 'Brain', icon: 'Brain', results: [{ title: 'Fresh result', snippet: 'new', url: '/brain/x' }] }],
      }));

    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
      </MemoryRouter>,
    );

    await act(async () => {
      fireEvent.keyDown(document, { key: 'k', metaKey: true });
    });

    const input = screen.getByPlaceholderText(/Go to page/);

    // Type first query and let its debounce elapse so the stale request fires.
    await act(async () => { fireEvent.change(input, { target: { value: 'aa' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(search).toHaveBeenNthCalledWith(1, 'aa', { silent: true });

    // Type second query; its cleanup marks the first effect cancelled.
    await act(async () => { fireEvent.change(input, { target: { value: 'bb' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(search).toHaveBeenNthCalledWith(2, 'bb', { silent: true });

    // Now the stale response finally arrives — it must be ignored.
    await act(async () => {
      resolveStale({
        sources: [{ id: 'brain', label: 'Brain', icon: 'Brain', results: [{ title: 'Stale result', snippet: 'old', url: '/brain/y' }] }],
        unavailableSources: [{ source: 'memory', label: 'Memory', partial: false }],
      });
      await Promise.resolve();
    });

    expect(screen.getByText('Fresh result')).toBeInTheDocument();
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    vi.useRealTimers();
  });
});

describe('CmdKSearch catalog lookup failure', () => {
  it('says catalog matches may be missing instead of a bare "No results", and clears on the next query', async () => {
    vi.useFakeTimers();
    listCatalogIngredients.mockRejectedValueOnce(new Error('catalog down'));
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
      </MemoryRouter>,
    );
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }); });
    const input = screen.getByPlaceholderText(/Go to page/);

    await act(async () => { fireEvent.change(input, { target: { value: 'zzzz' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByRole('alert')).toHaveTextContent(/catalog search failed/i);

    await act(async () => { fireEvent.change(input, { target: { value: 'zzzzy' } }); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText(/No results for/)).toBeInTheDocument();
    const status = screen.getByText(/No results for/).closest("[role=status]");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-controls");

    vi.useRealTimers();
  });
});

describe('CmdKSearch knowledge search failure', () => {
  it.each([false, true])('names unavailable sources with matching results: %s', async (hasMatches) => {
    vi.useFakeTimers();
    search
      .mockResolvedValueOnce({
        sources: hasMatches
          ? [{ id: 'brain', label: 'Brain', icon: 'Brain', results: [{ id: 'r1', title: 'Example result', url: '/brain/r1' }] }]
          : [],
        unavailableSources: [
          { source: 'brain', label: 'Brain', partial: true },
          { source: 'memory', label: 'Memory', partial: false },
        ],
      })
      .mockResolvedValueOnce({ sources: [], unavailableSources: [] });
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
      </MemoryRouter>,
    );
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }); });
    const input = screen.getByPlaceholderText(/Go to page/);

    await act(async () => { fireEvent.change(input, { target: { value: 'zzzz' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByRole('alert')).toHaveTextContent('Brain and Memory could not be fully searched, so results may be missing.');
    if (hasMatches) expect(screen.getByText('Example result')).toBeInTheDocument();
    expect(screen.queryByText(/No results for/)).not.toBeInTheDocument();

    await act(async () => { fireEvent.change(input, { target: { value: 'zzzzy' } }); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByText(/No results for/)).toBeInTheDocument();

    vi.useRealTimers();
  });

  it('shows a failure row instead of stale results when search() rejects, and clears on the next query', async () => {
    vi.useFakeTimers();
    search
      .mockResolvedValueOnce({ sources: [{ id: 'brain', label: 'Brain', icon: 'brain', results: [{ id: 'r1', title: 'Stale result', url: '/brain/r1' }] }] })
      .mockRejectedValueOnce(new Error('search down'))
      .mockResolvedValueOnce({ sources: [] });
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
      </MemoryRouter>,
    );
    await act(async () => { fireEvent.keyDown(document, { key: 'k', metaKey: true }); });
    const input = screen.getByPlaceholderText(/Go to page/);

    await act(async () => { fireEvent.change(input, { target: { value: 'aaaa' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByText('Stale result')).toBeInTheDocument();

    await act(async () => { fireEvent.change(input, { target: { value: 'bbbb' } }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(screen.getByRole('alert')).toHaveTextContent(/search failed/i);
    expect(screen.queryByText('Stale result')).not.toBeInTheDocument();

    await act(async () => { fireEvent.change(input, { target: { value: 'cccc' } }); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    vi.useRealTimers();
  });
});

describe('CmdKSearch multi-word page matching', () => {
  const IDEAS = { id: 'nav.brain.ideas', path: '/brain/ideas', label: 'Ideas', section: 'Brain', aliases: ['brain-ideas', 'ideas'], keywords: [] };
  const BACKUP = { id: 'nav.settings.backup', path: '/settings/backup', label: 'Backup', section: 'Settings', aliases: ['backup', 'settings-backup'], keywords: [] };
  const openAndSearch = async (query, nav = [...NAV, IDEAS, BACKUP]) => {
    getPaletteManifest.mockResolvedValue({ nav, actions: [] });
    render(
      <MemoryRouter initialEntries={['/current']}>
        <CmdKSearch />
        <LocationProbe />
      </MemoryRouter>,
    );
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
    const input = await screen.findByRole('combobox', { name: 'Command palette' });
    fireEvent.change(input, { target: { value: query } });
    await act(async () => {});
    return input;
  };

  it('matches a hyphenated alias from a spaced query and runs it on Enter', async () => {
    const input = await openAndSearch('brain ideas');
    expect(screen.getByRole('option', { name: /Ideas/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/brain/ideas'));
  });

  it.each(['feature priorities', 'audit priority'])('opens Settings > Features for "%s"', async (query) => {
    const input = await openAndSearch(query, NAV_COMMANDS_WITH_SEARCH);
    const option = screen.getByRole('option', { name: /Features/ });
    expect(option).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings/features'));
  });

  it('matches query words only at word starts, not inside another word', async () => {
    await openAndSearch('ai brain');
    expect(screen.queryByRole('option', { name: /Ideas/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Brain Inbox/ })).not.toBeInTheDocument();
  });

  it('matches a page when the query words span its label and section', async () => {
    await openAndSearch('backup settings');
    expect(screen.getByRole('option', { name: /Backup/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Ideas/ })).not.toBeInTheDocument();
  });
});

describe('CmdKSearch bundled navigation and shell', () => {
  function ShellProviders({ children, desktop }) {
    const [collapsed, setCollapsed] = useState(false);
    return (
      <ThemeProvider>
        <SidebarContext.Provider value={{ collapsed, setCollapsed, desktop }}>
          {children}
        </SidebarContext.Provider>
      </ThemeProvider>
    );
  }

  const openPalette = () => act(async () => {
    fireEvent.keyDown(document, { key: 'k', metaKey: true });
  });

  const renderShellPalette = async ({ desktop = true } = {}) => {
    localStorage.removeItem('portos-theme');
    render(
      <MemoryRouter initialEntries={['/current']}>
        <ShellProviders desktop={desktop}>
          <CmdKSearch />
          <LocationProbe />
        </ShellProviders>
      </MemoryRouter>,
    );
    await openPalette();
  };

  const searchFor = (value) => {
    const input = screen.getByRole('combobox', { name: 'Command palette' });
    fireEvent.change(input, { target: { value } });
    return input;
  };
  const optionFor = (text) => screen.getByRole('option', { name: new RegExp(text, 'i') });

  beforeEach(() => {
    getPaletteManifest.mockResolvedValue({
      actions: [{ id: 'meatspace_log_workout', label: 'Log a workout', section: 'Health' }],
    });
  });

  it.each([
    ['bakcup', 'Backup'],
    ['obsidain', 'Notes'],
    ['calender', '/calendar/agenda'],
    ['theme', 'Switch to light theme'],
    ['sidebar', 'Collapse sidebar'],
    ['pause', 'Pause Chief of Staff'],
    ['logout', 'Sign out'],
    ['new task', 'New Chief of Staff task'],
    ['cos', '/cos/'],
    ['mv', 'Music Video'],
  ])('selects the intended first command for %s', async (query, label) => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    await renderShellPalette();
    const input = searchFor(query);
    const top = screen.getAllByRole('option')[0];
    expect(top).toHaveTextContent(label);
    expect(input).toHaveAttribute('aria-activedescendant', top.id);
    if (query === 'theme') expect(screen.queryByRole('option', { name: /Three.js Models/ })).toBeNull();
    if (query === 'sidebar') expect(screen.queryByRole('option', { name: /Music Video Storyboard/ })).toBeNull();
  });

  it.each([
    ['Switch to light theme', ['theme', 'dark mode', 'light mode', 'appearance']],
    ['Choose theme', ['themes', 'colors', 'palette']],
    ['Collapse sidebar', ['sidebar', 'navigation', 'menu']],
    ['Pause Chief of Staff', ['pause', 'resume', 'cos', 'agents']],
    ['New Chief of Staff task', ['add task', 'new task', 'create task']],
    ['Sign out', ['logout', 'log out', 'lock']],
  ])('finds %s through every alias', async (label, aliases) => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    await renderShellPalette();
    for (const alias of aliases) {
      searchFor(alias);
      expect(optionFor(label)).toBeInTheDocument();
    }
  });

  it('toggles mode and opens the theme picker with keyboard focus', async () => {
    await renderShellPalette();
    fireEvent.keyDown(searchFor('theme'), { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await openPalette();
    searchFor('theme');
    await waitFor(() => expect(optionFor('Switch to dark theme')).toBeInTheDocument());
    searchFor('themes');
    fireEvent.click(optionFor('Choose theme'));
    expect(screen.getByRole('button', { name: 'Back to commands' })).toHaveFocus();
    const midnight = await screen.findByRole('button', { name: 'Use Classic Midnight mode' });
    expect(themePickerParent).toHaveBeenLastCalledWith(screen.getByRole('dialog', { name: 'Command palette' }));
    fireEvent.click(midnight);
    expect(midnight).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(midnight, { key: 'Escape' });
    expect(screen.getByRole('combobox')).toHaveValue('themes');
  });

  it('toggles the desktop sidebar and navigates to the task composer', async () => {
    await renderShellPalette();
    fireEvent.keyDown(searchFor('sidebar'), { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await openPalette();
    searchFor('sidebar');
    expect(optionFor('Expand sidebar')).toBeInTheDocument();
    fireEvent.keyDown(searchFor('new task'), { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/cos/tasks?new=task'));
  });

  it('confirms pause inline, then offers resume and toasts both results', async () => {
    await renderShellPalette();
    fireEvent.keyDown(searchFor('pause'), { key: 'Enter' });
    expect(pauseCos).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(pauseCos).not.toHaveBeenCalled();
    getCosStatus.mockResolvedValue({ running: true, paused: true });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm action' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Chief of Staff paused.'));
    expect(pauseCos).toHaveBeenCalledExactlyOnceWith(undefined, { silent: true });

    await openPalette();
    searchFor('resume');
    fireEvent.click(optionFor('Resume Chief of Staff'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Chief of Staff resumed.'));
    expect(resumeCos).toHaveBeenCalledExactlyOnceWith({ silent: true });
    expect(runPaletteAction).not.toHaveBeenCalled();
  });

  it('honors feature and viewport visibility and hides sign-out when password auth is off', async () => {
    getInstanceFeatures.mockResolvedValue({ features: FEATURES_OFF });
    getPaletteManifest.mockResolvedValue({
      nav: [{ id: 'nav.cos.tasks', label: 'Tasks', path: '/cos/tasks', feature: 'jira' }],
      actions: [],
    });
    await renderShellPalette({ desktop: false });
    for (const query of ['log out', 'sidebar', 'pause', 'new task']) {
      searchFor(query);
      expect(screen.queryByRole('group', { name: 'Shell' })).toBeNull();
    }
  });

  it('keeps pause and resume unavailable when the Chief of Staff daemon is stopped', async () => {
    getCosStatus.mockResolvedValue({ running: false, paused: true });
    await renderShellPalette();
    searchFor('resume');
    expect(screen.queryByRole('option', { name: /Resume Chief of Staff/ })).not.toBeInTheDocument();
  });

  it('signs out only after inline confirmation and opens the login page', async () => {
    getAuthStatus.mockResolvedValue({ enabled: true });
    const replace = vi.spyOn(window.location, 'replace').mockImplementation(() => {});
    try {
      await renderShellPalette();
      fireEvent.keyDown(searchFor('logout'), { key: 'Enter' });
      fireEvent.click(screen.getByRole('button', { name: 'Run' }));
      expect(logoutWithPassword).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm action' }));
      await waitFor(() => expect(replace).toHaveBeenCalledWith('/login'));
      expect(logoutWithPassword).toHaveBeenCalledExactlyOnceWith({ silent: true });
    } finally {
      replace.mockRestore();
    }
  });
});

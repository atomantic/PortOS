import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';

vi.mock('./MaintenancePanel.jsx', () => ({ default: () => null }));

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
}));
vi.mock('../ui/Toast');
vi.mock('../ThemePickerPanel', () => ({
  default: () => <div>Theme picker</div>,
}));

import { getSettings, patchSettingsSlice, updateSettings } from '../../services/apiSystem.js';
import { GeneralTab } from './GeneralTab';
import InstanceAppIconContext from '../InstanceAppIconContext.js';
import Logo from '../Logo.jsx';
import { KEYBOARD_HELP_OPEN_EVENT } from '../../hooks/useKeyboardHelp.js';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../../lib/a11yKeyboard.js';

const SETTINGS = {
  timezone: 'UTC',
  location: { lat: 37.7749, lon: -122.4194 },
};
const CONFIRM = 'Discard your unsaved General settings changes?';

const timezoneCard = () => screen.getByRole('heading', { name: 'Timezone' }).parentElement;
const locationCard = () => screen.getByRole('heading', { name: 'Location' }).parentElement;

const renderTab = async ({ expectedTimezone = 'UTC', wrapper } = {}) => {
  const router = createMemoryRouter([
    { path: '/settings/general', element: <GeneralTab /> },
    { path: '/settings/security', element: <div>Security settings</div> },
  ], { initialEntries: ['/settings/general'] });
  render(<RouterProvider router={router} />, { wrapper });
  if (expectedTimezone === null) {
    await screen.findByLabelText('Timezone (IANA)');
  } else {
    await screen.findByDisplayValue(expectedTimezone);
  }
  return router;
};

const navigate = (router, to) => act(async () => { await router.navigate(to); });
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
};

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue(SETTINGS);
  updateSettings.mockResolvedValue({});
  patchSettingsSlice.mockResolvedValue({});
});

describe('GeneralTab unsaved changes', () => {
  it('omits the relocated Video editing card from General settings', async () => {
    await renderTab();
    expect(screen.queryByRole('heading', { name: 'Video editing' })).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: 'Audio track limit' })).toBeNull();
  });

  it('places save-backed settings before the instant theme picker', async () => {
    await renderTab();

    const headings = screen.getAllByRole('heading').map(heading => heading.textContent);
    expect(headings).toEqual(expect.arrayContaining(['Timezone', 'Interface Theme']));
    expect(headings.indexOf('Timezone')).toBeLessThan(headings.indexOf('Interface Theme'));
    expect(screen.getByTestId('general-timezone-card').parentElement).toHaveClass(
      'grid-cols-1',
      '@min-[52rem]:grid-cols-2',
    );
  });

  it('gives Latitude and Longitude fields enough width so labels stay on one line', async () => {
    await renderTab();
    const latField = screen.getByLabelText('Latitude (-90 to 90)').closest('div');
    const lonField = screen.getByLabelText('Longitude (-180 to 180)').closest('div');
    expect(latField).toHaveClass('sm:max-w-[13rem]');
    expect(lonField).toHaveClass('sm:max-w-[13rem]');
  });

  it('shows a retry state after a failed load and never exposes blank editable settings', async () => {
    getSettings.mockRejectedValueOnce(new Error('settings offline'));
    render(<RouterProvider router={createMemoryRouter([
      { path: '/settings/general', element: <GeneralTab /> },
    ], { initialEntries: ['/settings/general'] })} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load general settings');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
    expect(screen.queryByLabelText('Timezone (IANA)')).toBeNull();
    expect(screen.queryByLabelText('Latitude (-90 to 90)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByDisplayValue('UTC')).toBeInTheDocument());
    expect(screen.getByLabelText('Latitude (-90 to 90)')).toHaveValue(String(SETTINGS.location.lat));
    expect(getSettings).toHaveBeenCalledTimes(2);
  });

  it('ignores an older StrictMode load failure after the current load succeeds', async () => {
    const olderLoad = deferred();
    const currentLoad = deferred();
    getSettings
      .mockReturnValueOnce(olderLoad.promise)
      .mockReturnValueOnce(currentLoad.promise);
    const router = createMemoryRouter([
      { path: '/settings/general', element: <GeneralTab /> },
    ], { initialEntries: ['/settings/general'] });
    render(<StrictMode><RouterProvider router={router} /></StrictMode>);

    await act(async () => { currentLoad.resolve(SETTINGS); });
    expect(await screen.findByDisplayValue('UTC')).toBeInTheDocument();
    await act(async () => { olderLoad.reject(new Error('stale settings request')); });

    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.getByLabelText('Timezone (IANA)')).toHaveValue('UTC');
    expect(screen.getByLabelText('Latitude (-90 to 90)')).toHaveValue(String(SETTINGS.location.lat));
  });

  it('marks each edited section dirty, arms beforeunload, and clears when values are restored', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    await renderTab();

    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: 'America/New_York' },
    });
    expect(within(timezoneCard()).getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Timezone has unsaved changes' })).toBeInTheDocument();
    expect(within(locationCard()).queryByText('Unsaved changes')).toBeNull();

    fireEvent.change(screen.getByLabelText('Latitude (-90 to 90)'), {
      target: { value: '40.7128' },
    });
    expect(within(locationCard()).getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Location has unsaved changes' })).toBeInTheDocument();
    await waitFor(() => {
      expect(add.mock.calls.some(([type]) => type === 'beforeunload')).toBe(true);
    });

    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: SETTINGS.timezone },
    });
    fireEvent.change(screen.getByLabelText('Latitude (-90 to 90)'), {
      target: { value: String(SETTINGS.location.lat) },
    });
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    await waitFor(() => {
      expect(remove.mock.calls.some(([type]) => type === 'beforeunload')).toBe(true);
    });
  });

  it('keeps the current route and draft when navigation is canceled', async () => {
    const router = await renderTab();
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: 'America/New_York' },
    });

    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    await waitFor(() => expect(screen.queryByText(CONFIRM)).toBeNull());
    expect(router.state.location.pathname).toBe('/settings/general');
    expect(screen.getByLabelText('Timezone (IANA)')).toHaveValue('America/New_York');
  });

  it('discards the draft and runs the parked Settings navigation', async () => {
    const router = await renderTab();
    fireEvent.change(screen.getByLabelText('Longitude (-180 to 180)'), {
      target: { value: '-74.006' },
    });

    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    expect(await screen.findByText('Security settings')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/settings/security');
  });

  it('resets the draft when Settings preserves General across a stale tab route', async () => {
    const router = createMemoryRouter([
      { path: '/settings/:tab', element: <GeneralTab /> },
    ], { initialEntries: ['/settings/old-tab'] });
    render(<RouterProvider router={router} />);
    const timezoneInput = await screen.findByDisplayValue('UTC');
    fireEvent.change(timezoneInput, { target: { value: 'America/New_York' } });

    await navigate(router, '/settings/general');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/general'));
    expect(screen.getByLabelText('Timezone (IANA)')).toHaveValue('UTC');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('advances only the successful section baseline', async () => {
    const router = await renderTab();
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: 'America/New_York' },
    });
    fireEvent.change(screen.getByLabelText('Latitude (-90 to 90)'), {
      target: { value: '40.7128' },
    });

    await act(async () => {
      fireEvent.click(within(timezoneCard()).getByRole('button', { name: 'Save' }));
    });
    expect(updateSettings).toHaveBeenCalledWith(
      { timezone: 'America/New_York' },
      { silent: true },
    );
    expect(within(timezoneCard()).queryByText('Unsaved changes')).toBeNull();
    expect(within(locationCard()).getByText('Unsaved changes')).toBeInTheDocument();

    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    await act(async () => {
      fireEvent.click(within(locationCard()).getByRole('button', { name: 'Save' }));
    });
    expect(patchSettingsSlice).toHaveBeenLastCalledWith(
      'location',
      { lat: 40.7128, lon: SETTINGS.location.lon },
      { silent: true },
    );
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('locks each section during its save without hiding another section\'s discard prompt', async () => {
    const timezoneSave = deferred();
    const locationSave = deferred();
    updateSettings.mockReturnValueOnce(timezoneSave.promise);
    patchSettingsSlice.mockReturnValueOnce(locationSave.promise);
    const router = await renderTab();
    const timezoneInput = screen.getByLabelText('Timezone (IANA)');
    const latitudeInput = screen.getByLabelText('Latitude (-90 to 90)');
    const longitudeInput = screen.getByLabelText('Longitude (-180 to 180)');
    fireEvent.change(timezoneInput, { target: { value: 'America/New_York' } });
    fireEvent.change(latitudeInput, { target: { value: '40.7128' } });

    fireEvent.click(within(timezoneCard()).getByRole('button', { name: 'Save' }));
    expect(timezoneInput).toBeDisabled();
    expect(latitudeInput).not.toBeDisabled();
    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    await act(async () => { timezoneSave.resolve({}); });
    fireEvent.click(within(locationCard()).getByRole('button', { name: 'Save' }));
    expect(latitudeInput).toBeDisabled();
    expect(longitudeInput).toBeDisabled();
    await navigate(router, '/settings/security');
    expect(screen.queryByText(CONFIRM)).toBeNull();
    await act(async () => { locationSave.resolve({}); });
    expect(await screen.findByText('Security settings')).toBeInTheDocument();
  });

  it('discards only the unsaved section while another section save is in flight', async () => {
    const timezoneSave = deferred();
    updateSettings.mockReturnValueOnce(timezoneSave.promise);
    const router = createMemoryRouter([
      { path: '/settings/:tab', element: <GeneralTab /> },
    ], { initialEntries: ['/settings/old-tab'] });
    render(<RouterProvider router={router} />);
    const timezoneInput = await screen.findByDisplayValue('UTC');
    const latitudeInput = screen.getByLabelText('Latitude (-90 to 90)');
    fireEvent.change(timezoneInput, { target: { value: 'America/New_York' } });
    fireEvent.change(latitudeInput, { target: { value: '40.7128' } });
    fireEvent.click(within(timezoneCard()).getByRole('button', { name: 'Save' }));

    await navigate(router, '/settings/general');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/settings/general'));
    expect(timezoneInput).toHaveValue('America/New_York');
    expect(timezoneInput).toBeDisabled();
    expect(latitudeInput).toHaveValue(String(SETTINGS.location.lat));
    await act(async () => { timezoneSave.resolve({}); });
    expect(timezoneInput).toHaveValue('America/New_York');
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('keeps a failed timezone save dirty and guarded', async () => {
    updateSettings.mockRejectedValueOnce(new Error('timezone offline'));
    const router = await renderTab();
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: 'America/New_York' },
    });

    await act(async () => {
      fireEvent.click(within(timezoneCard()).getByRole('button', { name: 'Save' }));
    });
    expect(within(timezoneCard()).getByRole('alert')).toHaveTextContent('timezone offline');
    expect(within(timezoneCard()).getByText('Unsaved changes')).toBeInTheDocument();

    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
  });

  it('keeps a failed location save dirty and guarded', async () => {
    patchSettingsSlice.mockRejectedValueOnce(new Error('location offline'));
    const router = await renderTab();
    fireEvent.change(screen.getByLabelText('Longitude (-180 to 180)'), {
      target: { value: '-74.006' },
    });

    await act(async () => {
      fireEvent.click(within(locationCard()).getByRole('button', { name: 'Save' }));
    });
    expect(within(locationCard()).getByRole('alert')).toHaveTextContent('location offline');
    expect(within(locationCard()).getByText('Unsaved changes')).toBeInTheDocument();

    await navigate(router, '/settings/security');
    expect(screen.getByText(CONFIRM)).toBeInTheDocument();
  });

  it('keeps each section\'s save error apart and retires it when that section is edited', async () => {
    updateSettings.mockRejectedValueOnce(new Error('timezone offline'));
    patchSettingsSlice.mockRejectedValueOnce(new Error('location offline'));
    await renderTab();
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), { target: { value: 'America/New_York' } });
    fireEvent.change(screen.getByLabelText('Longitude (-180 to 180)'), { target: { value: '-74.006' } });
    await act(async () => { fireEvent.click(within(timezoneCard()).getByRole('button', { name: 'Save' })); });
    await act(async () => { fireEvent.click(within(locationCard()).getByRole('button', { name: 'Save' })); });
    expect(within(timezoneCard()).getByRole('alert')).toHaveTextContent('timezone offline');
    expect(within(locationCard()).getByRole('alert')).toHaveTextContent('location offline');

    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), { target: { value: 'Europe/Paris' } });
    expect(within(timezoneCard()).queryByRole('alert')).toBeNull();
    expect(within(locationCard()).getByRole('alert')).toHaveTextContent('location offline');
  });
});

function IconShell({ children }) {
  const [icon, setIcon] = useState('jade');
  return (
    <InstanceAppIconContext value={{ icon, setIcon }}>
      <Logo ariaLabel="Header icon" size={22} />
      <Logo ariaLabel="Sidebar icon" size={28} />
      {children}
    </InstanceAppIconContext>
  );
}

describe('App icon', () => {
  it('keeps the shell and browser icons on the saved choice until a save succeeds', async () => {
    getSettings.mockResolvedValueOnce({ ...SETTINGS, instanceAppIcon: 'jade' });
    const head = ['icon', 'apple-touch-icon', 'manifest'].map(rel => {
      const link = document.createElement('link');
      link.rel = rel;
      link.setAttribute('href', '/initial');
      document.head.append(link);
      return link;
    });
    try {
      await renderTab({ wrapper: IconShell });
      const chromeIcons = screen.getAllByRole('img', { name: /^(Header|Sidebar) icon$/ });
      const expectChromeIcons = (src) => chromeIcons.forEach(img => expect(img).toHaveAttribute('src', src));
      expectChromeIcons('/app-icons/jade/apple-touch-icon.png');
      expect(screen.getByRole('radio', { name: 'Jade Circuit' })).toBeChecked();
      const save = screen.getByRole('button', { name: 'Save icon' });
      expect(save).toBeDisabled();
      fireEvent.click(screen.getByRole('radio', { name: 'Violet Orbit' }));
      expect(head.map(link => link.getAttribute('href'))).toEqual(['/initial', '/initial', '/initial']);
      updateSettings.mockRejectedValueOnce(new Error('Offline'));
      fireEvent.click(save);
      await screen.findByText('Offline');
      expectChromeIcons('/app-icons/jade/apple-touch-icon.png');
      expect(head.map(link => link.getAttribute('href'))).toEqual(['/initial', '/initial', '/initial']);
      updateSettings.mockResolvedValueOnce({ instanceAppIcon: 'violet' });
      fireEvent.click(save);
      await waitFor(() => expect(head.map(link => link.getAttribute('href'))).toEqual([
        '/app-icons/violet/favicon.png', '/app-icons/violet/apple-touch-icon.png', '/instance-icon/manifest.json?icon=violet',
      ]));
      expect(updateSettings).toHaveBeenCalledWith({ instanceAppIcon: 'violet' }, { silent: true });
      expectChromeIcons('/app-icons/violet/apple-touch-icon.png');
      expect(save).toBeDisabled();

      fireEvent.click(screen.getByRole('radio', { name: 'Classic' }));
      updateSettings.mockResolvedValueOnce({ instanceAppIcon: 'classic' });
      fireEvent.click(save);
      await waitFor(() => expectChromeIcons('/portos-logo.png'));
    } finally {
      head.forEach(link => link.remove());
    }
  });
});

describe('GeneralTab keyboard shortcuts', () => {
  it('persists the Single-character shortcuts switch and opens the shortcut guide via button', async () => {
    window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
    const onOpenHelp = vi.fn();
    document.addEventListener(KEYBOARD_HELP_OPEN_EVENT, onOpenHelp);
    try {
      await renderTab();
      const toggle = screen.getByRole('switch', { name: 'Single-character shortcuts' });
      expect(toggle).toHaveAttribute('aria-checked', 'true');

      fireEvent.click(toggle);
      expect(toggle).toHaveAttribute('aria-checked', 'false');
      expect(window.localStorage.getItem(SINGLE_CHAR_SHORTCUTS_KEY)).toBe('0');

      fireEvent.click(screen.getByRole('button', { name: 'View keyboard shortcuts' }));
      expect(onOpenHelp).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener(KEYBOARD_HELP_OPEN_EVENT, onOpenHelp);
      window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
    }
  });
});

import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';
import { BrowserPagesSection } from '../components/browser/BrowserContentSections';
import socket from '../services/socket';
import BrowserLivePage from './BrowserLive';

vi.mock('../services/socket', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: new EventEmitter() };
});

const sent = (event) => socket.emit.mock.calls
  .filter(([name]) => name === `browser-live:${event}`).map(([, payload]) => payload);
const receive = (event, payload) => act(() => { socket.emit(`browser-live:${event}`, { viewId: sent('open').at(-1).viewId, ...payload }); });
const connection = (connected) => {
  socket.connected = connected;
  act(() => { socket.emit(connected ? 'connect' : 'disconnect'); });
};
let visibility;
const setVisibility = (state) => {
  visibility = state;
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
};

const renderPage = (path = '/browser/live/TAB1') => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/browser/live/:targetId" element={<BrowserLivePage />} />
      <Route path="/browser" element={<BrowserPagesSection status={{ pages: [{ id: 'TAB1', title: 'Example', url: 'https://example.com/', type: 'page' }] }} isConnected showPages setShowPages={() => {}} />} />
    </Routes>
  </MemoryRouter>,
);
const goLive = () => {
  receive('state', { url: 'https://example.com/', title: 'Example', visible: true });
  receive('frame', { seq: 1, mime: 'image/jpeg', data: 'AAAA' });
};

beforeEach(() => {
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  socket.connected = true;
  vi.spyOn(socket, 'emit');
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('opens from the tab list, shows the tab and takes each frame, then closes on leaving', async () => {
  renderPage('/browser');
  await userEvent.click(screen.getByRole('link', { name: 'View Example live' }));
  expect(sent('open')).toEqual([{ viewId: expect.any(String), targetId: 'TAB1' }]);
  expect(screen.getByText('Connecting')).toBeInTheDocument();
  expect(screen.getByText(/brought the tab to the front/)).toBeInTheDocument();

  goLive();
  expect(screen.getByText('Live')).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: 'Example' })).toBeInTheDocument();
  expect(screen.getByText('https://example.com/')).toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'Live picture of Example' })).toHaveAttribute('src', 'data:image/jpeg;base64,AAAA');
  const { viewId } = sent('open')[0];
  expect(sent('ack')).toEqual([{ viewId, seq: 1 }]);

  await userEvent.click(screen.getByRole('link', { name: 'Browser' }));
  expect(sent('close')).toEqual([{ viewId }]);
  expect(socket.eventNames()).toEqual([]);
});

it('ignores events of an earlier view', () => {
  renderPage();
  receive('frame', { viewId: '00000000-0000-4000-8000-000000000009', seq: 1, mime: 'image/jpeg', data: 'OLD' });
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
  expect(sent('ack')).toEqual([]);
});

describe('pausing', () => {
  it('stops frames while this page is hidden and resumes the same view', () => {
    renderPage();
    goLive();
    setVisibility('hidden');
    expect(screen.getByText('Paused')).toBeInTheDocument();
    setVisibility('visible');
    expect(sent('pause').map(({ paused }) => paused)).toEqual([true, false]);
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(sent('open')).toHaveLength(1);
  });

  it('waits to open, which activates the tab, until this page is visible', () => {
    visibility = 'hidden';
    renderPage();
    expect(sent('open')).toEqual([]);
    setVisibility('visible');
    expect(sent('open')).toHaveLength(1);
  });

  it('offers to bring a covered tab back to the front', async () => {
    renderPage();
    goLive();
    receive('state', { url: 'https://example.com/', title: 'Example', visible: false });
    expect(screen.getByText('Paused')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show this tab' }));
    expect(sent('close')).toHaveLength(1);
    expect(sent('open')).toHaveLength(2);
  });
});

describe('ending', () => {
  it.each([
    ['closed', { reason: 'tab-closed' }, /not open in PortOS Browser/, false],
    ['error', { code: 'TAB_NOT_FOUND' }, /not open in PortOS Browser/, false],
    ['error', { code: 'VALIDATION_ERROR' }, /not open in PortOS Browser/, false],
    ['closed', { reason: 'browser-closed' }, /stopped or did not answer/, true],
    ['error', { code: 'HOST_CONTROL_FORBIDDEN' }, /needs an operator session/, true],
    ['error', { code: 'UNKNOWN' }, /could not show this tab/, true],
  ])('explains %s %j and links back to the list', (event, payload, text, canRetry) => {
    renderPage();
    receive(event, payload);
    const alert = within(screen.getByRole('alert'));
    expect(screen.getByText('Closed')).toBeInTheDocument();
    expect(alert.getByText(text)).toBeInTheDocument();
    expect(alert.getByRole('link', { name: 'Back to open pages' })).toHaveAttribute('href', '/browser');
    expect(Boolean(alert.queryByRole('button', { name: 'Try again' }))).toBe(canRetry);
  });

  it('reconnects a dropped view by itself, but reopens a replaced one only on request', async () => {
    renderPage();
    goLive();
    connection(false);
    expect(screen.getByText('Connecting')).toBeInTheDocument();
    connection(true);
    expect(sent('open')).toHaveLength(2);

    receive('closed', { reason: 'replaced' });
    connection(false);
    connection(true);
    setVisibility('hidden');
    setVisibility('visible');
    expect(sent('open')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(sent('open')).toHaveLength(3);
  });
});

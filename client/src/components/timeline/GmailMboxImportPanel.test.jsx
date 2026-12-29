import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import GmailMboxImportPanel from './GmailMboxImportPanel';

const api = vi.hoisted(() => ({ importGmailMbox: vi.fn() }));
vi.mock('../../services/apiTimeline.js', () => ({ importGmailMbox: api.importGmailMbox }));
vi.mock('../ui/Toast');

const summary = {
  messages: 12,
  sent: 4,
  received: 8,
  uniqueCorrespondents: 3,
  from: '2024-01-15T12:00:00.000Z',
  to: '2024-06-20T12:00:00.000Z',
  topCorrespondents: [{ email: 'alice@example.com' }, { email: 'bob@example.com' }],
};
const previewRes = (extra) => ({ dryRun: true, mapped: 12, summary, ...extra });

const openPanel = (props = {}) => {
  render(<GmailMboxImportPanel {...props} />);
  fireEvent.click(screen.getByRole('button', { name: /Import Gmail history/ }));
};

beforeEach(() => vi.clearAllMocks());

it('omits the file picker and gates Preview on a non-empty path', () => {
  openPanel();
  expect(document.querySelector('input[type="file"]')).toBeNull();

  const previewBtn = screen.getByRole('button', { name: 'Preview' });
  expect(previewBtn).toBeDisabled();

  const pathInput = screen.getByLabelText(/Path to \.mbox file/);
  fireEvent.change(pathInput, { target: { value: '   ' } });
  expect(previewBtn).toBeDisabled();

  fireEvent.change(pathInput, { target: { value: '/tmp/mail.mbox' } });
  expect(previewBtn).toBeEnabled();
});

it('renders preview summary fields with trimmed path and email options', async () => {
  api.importGmailMbox.mockResolvedValueOnce(previewRes());
  openPanel();

  fireEvent.change(screen.getByLabelText(/Path to \.mbox file/), { target: { value: '  /tmp/mail.mbox  ' } });
  fireEvent.change(screen.getByLabelText(/Your email/), { target: { value: '  me@example.com  ' } });

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview' })); });

  expect(api.importGmailMbox).toHaveBeenCalledWith({
    path: '/tmp/mail.mbox',
    yourEmail: 'me@example.com',
    preview: true,
    silent: true,
  });
  expect(await screen.findByText('12 message(s): 4 sent, 8 received')).toBeTruthy();
  expect(screen.getByText('3 unique correspondent(s)')).toBeTruthy();
  expect(screen.getByText(/Range:/)).toBeTruthy();
  expect(screen.getByText(/Top: alice@example\.com, bob@example\.com/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Import 12 messages' })).toBeEnabled();
});

it('invalidates stale in-flight preview responses when editing path or email', async () => {
  let resolvePathReq;
  api.importGmailMbox.mockImplementationOnce(() => new Promise((resolve) => { resolvePathReq = resolve; }));

  openPanel();
  const pathInput = screen.getByLabelText(/Path to \.mbox file/);
  const emailInput = screen.getByLabelText(/Your email/);

  fireEvent.change(pathInput, { target: { value: '/tmp/old.mbox' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

  // Editing the path while the first request is in flight invalidates it.
  fireEvent.change(pathInput, { target: { value: '/tmp/new.mbox' } });
  await act(async () => { resolvePathReq(previewRes()); });
  expect(screen.queryByText(/12 message\(s\)/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();

  // Editing the email while a second request is in flight also invalidates it.
  let resolveEmailReq;
  api.importGmailMbox.mockImplementationOnce(() => new Promise((resolve) => { resolveEmailReq = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(emailInput, { target: { value: 'other@example.com' } });
  await act(async () => { resolveEmailReq(previewRes()); });
  expect(screen.queryByText(/12 message\(s\)/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();
});

it('commits import, invokes onImported when records are added, and preserves path on reset', async () => {
  const onImported = vi.fn();
  api.importGmailMbox
    .mockResolvedValueOnce(previewRes())
    .mockResolvedValueOnce({ recorded: 10, skipped: 2 });

  openPanel({ onImported });
  const pathInput = screen.getByLabelText(/Path to \.mbox file/);
  fireEvent.change(pathInput, { target: { value: '/tmp/mail.mbox' } });

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview' })); });
  const importBtn = await screen.findByRole('button', { name: 'Import 12 messages' });

  await act(async () => { fireEvent.click(importBtn); });
  await waitFor(() => expect(api.importGmailMbox).toHaveBeenCalledTimes(2));

  expect(api.importGmailMbox).toHaveBeenNthCalledWith(2, {
    path: '/tmp/mail.mbox',
    yourEmail: '',
    preview: false,
    silent: true,
  });
  expect(onImported).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('Import complete')).toBeTruthy();
  expect(screen.getByText('10 message(s) imported, 2 already present.')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: 'Import another' }));
  expect(screen.queryByText('Import complete')).toBeNull();
  expect(pathInput).toHaveValue('/tmp/mail.mbox');
  expect(screen.getByRole('button', { name: 'Preview' })).toBeEnabled();
});

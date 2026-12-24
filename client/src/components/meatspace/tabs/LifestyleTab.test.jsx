import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../../../services/apiMeatspace.js', () => ({
  getMeatspaceConfig: vi.fn(),
  updateMeatspaceConfig: vi.fn(async (data) => data),
}));
vi.mock('../../ui/Toast');

import { getMeatspaceConfig, updateMeatspaceConfig } from '../../../services/apiMeatspace.js';
import LifestyleTab from './LifestyleTab';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('LifestyleTab profile load', () => {
  it('offers no form or Save after a failed read, so defaults are never written over the stored profile', async () => {
    getMeatspaceConfig.mockRejectedValueOnce(new Error('boom'));
    render(<LifestyleTab />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load your lifestyle profile');
    expect(screen.queryByRole('button', { name: /Save/ })).toBeNull();
    expect(getMeatspaceConfig).toHaveBeenLastCalledWith({ silent: true });

    getMeatspaceConfig.mockResolvedValueOnce({ sex: 'female', lifestyle: { smokingStatus: 'former', exerciseMinutesPerWeek: 60 } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const save = await screen.findByRole('button', { name: /Save/ });
    expect(screen.getByLabelText('Exercise (minutes/week)')).toHaveValue('60');
    fireEvent.click(screen.getByRole('button', { name: 'Never' }));
    await act(async () => { fireEvent.click(save); });
    expect(updateMeatspaceConfig).toHaveBeenCalledWith({ lifestyle: { smokingStatus: 'never' } });
    expect(updateMeatspaceConfig).toHaveBeenCalledTimes(1);
  });
});

it('keeps a loaded profile when an older Retry read fails after a newer one succeeded', async () => {
  getMeatspaceConfig.mockRejectedValueOnce(new Error('boom'));
  render(<LifestyleTab />);
  const retry = await screen.findByRole('button', { name: 'Retry' });

  let rejectOlder;
  getMeatspaceConfig.mockImplementationOnce(() => new Promise((_, reject) => { rejectOlder = reject; }));
  fireEvent.click(retry);
  getMeatspaceConfig.mockResolvedValueOnce({ sex: 'female', lifestyle: {} });
  fireEvent.click(retry);
  expect(await screen.findByRole('button', { name: /Save/ })).toBeTruthy();

  await act(async () => { rejectOlder(new Error('late')); });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('button', { name: /Save/ })).toBeTruthy();
});

it('exposes the selected profile and questionnaire answers inside their named groups', async () => {
  getMeatspaceConfig.mockResolvedValueOnce({ sex: 'female', lifestyle: { smokingStatus: 'former' } });
  render(<LifestyleTab />);

  const profile = within(await screen.findByRole('group', { name: 'Biological Sex' }));
  expect(profile.getByRole('button', { name: 'Female', pressed: true })).toBeInTheDocument();
  const smoking = within(screen.getByRole('group', { name: 'Smoking Status' }));
  const former = smoking.getByRole('button', { name: 'Former', pressed: true });
  const never = smoking.getByRole('button', { name: 'Never', pressed: false });
  fireEvent.click(never);
  expect(never).toHaveAttribute('aria-pressed', 'true');
  expect(former).toHaveAttribute('aria-pressed', 'false');
});

it('shows an answer changed elsewhere after a save instead of offering the old one again', async () => {
  getMeatspaceConfig.mockResolvedValueOnce({ sex: null, lifestyle: { smokingStatus: 'never', exerciseMinutesPerWeek: 60 } });
  updateMeatspaceConfig.mockResolvedValueOnce({ sex: null, lifestyle: { smokingStatus: 'former', exerciseMinutesPerWeek: 300 } });
  render(<LifestyleTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Former' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  expect(screen.getByLabelText('Exercise (minutes/week)')).toHaveValue('300');
  expect(screen.queryByText('Unsaved changes')).toBeNull();
});

it('flags edits to either section as unsaved until Save succeeds, and names the sex source plainly', async () => {
  getMeatspaceConfig.mockResolvedValueOnce({ sex: 'female', sexSource: 'mortalloom', lifestyle: { smokingStatus: 'never' } });
  render(<LifestyleTab />);

  expect(await screen.findByText('synced from MortalLoom')).toBeInTheDocument();
  expect(screen.queryByText('Unsaved changes')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Male' }));
  expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Female' }));
  expect(screen.queryByText('Unsaved changes')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Former' }));
  expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  expect(screen.queryByText('Unsaved changes')).toBeNull();
  // Only the edited answer: the sex source and answers changed elsewhere stay as stored.
  expect(updateMeatspaceConfig).toHaveBeenCalledWith({ lifestyle: { smokingStatus: 'former' } });
});

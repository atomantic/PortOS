import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import VideoGenStatusBar, { VideoGenActionBar } from './VideoGenStatusBar.jsx';

vi.mock('../settings/LocalSetupPanel', () => ({
  default: ({ pythonPath }) => <div data-testid="local-setup-panel">{pythonPath || 'no-python'}</div>,
}));

vi.mock('./RuntimeFingerprint', () => ({
  default: () => <div data-testid="runtime-fingerprint" />,
}));

vi.mock('../../services/apiSystem.js', () => ({
  patchSettingsSlice: vi.fn(async () => ({})),
}));

describe('VideoGenActionBar', () => {
  it('renders Episode and Settings with 44px small-viewport touch target classes', () => {
    const onOpenEpisode = vi.fn();
    const onOpenSettings = vi.fn();
    render(<VideoGenActionBar onOpenEpisode={onOpenEpisode} onOpenSettings={onOpenSettings} />);

    const episodeBtn = screen.getByRole('button', { name: /Episode/i });
    const settingsBtn = screen.getByRole('button', { name: /Settings/i });
    expect(episodeBtn).toHaveClass('max-sm:min-h-11', 'pointer-coarse:min-h-11');
    expect(settingsBtn).toHaveClass('max-sm:min-h-11', 'pointer-coarse:min-h-11');

    fireEvent.click(episodeBtn);
    fireEvent.click(settingsBtn);
    expect(onOpenEpisode).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

describe('VideoGenStatusBar', () => {
  it('shows the disconnected alert, Diagnostics, Refresh status, and Set up Local Python card', () => {
    const onRefresh = vi.fn();
    render(
      <VideoGenStatusBar
        status={{
          connected: false,
          pythonPath: '',
          pythonVersion: '3.12.0',
          runtime: { host: { chip: 'Apple M4', os: 'macOS' }, runtimes: {} },
        }}
        statusLoading={false}
        onRefresh={onRefresh}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Local Python not configured');
    expect(screen.getByText('Diagnostics')).toHaveClass('max-sm:min-h-11', 'pointer-coarse:min-h-11');
    const refreshBtn = screen.getByRole('button', { name: 'Refresh status' });
    expect(refreshBtn).toHaveClass('max-sm:min-h-11', 'max-sm:min-w-11', 'pointer-coarse:min-h-11');
    expect(screen.getByRole('heading', { name: 'Set up Local Python' })).toBeInTheDocument();
    expect(screen.getByTestId('local-setup-panel')).toBeInTheDocument();

    fireEvent.click(refreshBtn);
    expect(onRefresh).toHaveBeenCalledWith({ fresh: true });
  });

  it('shows Local ready and hides the setup panel when connected', () => {
    render(
      <VideoGenStatusBar
        status={{ connected: true, pythonPath: '/opt/example/python3' }}
        statusLoading={false}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText('Local ready')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Set up Local Python|Install missing Python packages/ })).not.toBeInTheDocument();
  });
});

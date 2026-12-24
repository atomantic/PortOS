import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ImageGenHeader from './ImageGenHeader';

describe('ImageGenHeader', () => {
  it('offers the update on a runtime that is ready for single images only and keeps rounded-full badge', () => {
    const onInstallRuntime = vi.fn();
    render(<ImageGenHeader
      status={{ ready: true, value: { model: 'Example model', reason: 'Reference-image editing needs a runtime update', remedy: { kind: 'install-torch-venv', label: 'Update runtime' } } }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onInstallRuntime }}
    />);

    const badge = screen.getByText(/Ready — Example model/).closest('span');
    expect(badge).toHaveClass('rounded-full');
    fireEvent.click(screen.getByRole('button', { name: 'Update runtime' }));
    expect(onInstallRuntime).toHaveBeenCalledWith('install-torch-venv');
  });

  it('renders unavailable state as a rounded-lg alert card with a single toolbar Settings button', () => {
    const onOpenSettings = vi.fn();
    render(<ImageGenHeader
      status={{
        ready: false,
        unknown: false,
        value: { mode: 'codex', reason: 'Codex CLI is not installed or not in PATH' },
      }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onOpenSettings, onRefresh: vi.fn() }}
    />);

    const alert = screen.getByRole('alert');
    expect(alert.tagName).toBe('DIV');
    expect(alert).toHaveClass('rounded-lg', 'px-3', 'py-2.5');
    expect(alert).not.toHaveClass('rounded-full');
    expect(alert).toHaveTextContent('Unavailable: Codex CLI is not installed or not in PATH');

    const settingsButtons = screen.getAllByRole('button', { name: /Settings/i });
    expect(settingsButtons).toHaveLength(1);
    expect(alert).not.toContainElement(settingsButtons[0]);
    fireEvent.click(settingsButtons[0]);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('shows plain-language unavailability reason and keeps technicalDetail inside a collapsible disclosure', () => {
    const onOpenSettings = vi.fn();
    render(<ImageGenHeader
      status={{
        ready: false,
        unknown: false,
        value: {
          mode: 'codex',
          reason: 'Codex is not installed on this machine. Install it or choose another provider in Settings.',
          technicalDetail: 'spawn codex ENOENT',
        },
      }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onOpenSettings, onRefresh: vi.fn() }}
    />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unavailable: Codex is not installed on this machine.');
    const details = alert.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('Technical details');
    expect(details).toHaveTextContent('spawn codex ENOENT');
    fireEvent.click(screen.getByRole('button', { name: /Settings/i }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('retains the self-serve remedy button inside an unavailable alert card without duplicating Settings', () => {
    const onInstallRuntime = vi.fn();
    render(<ImageGenHeader
      status={{
        ready: false,
        unknown: false,
        value: {
          mode: 'local',
          reason: 'Local runtime is not installed',
          remedy: { kind: 'install-torch-venv', label: 'Install runtime' },
        },
      }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onInstallRuntime, onOpenSettings: vi.fn(), onRefresh: vi.fn() }}
    />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveClass('rounded-lg');
    expect(screen.getAllByRole('button', { name: /Settings/i })).toHaveLength(1);

    const remedyBtn = screen.getByRole('button', { name: 'Install runtime' });
    expect(alert).toContainElement(remedyBtn);
    fireEvent.click(remedyBtn);
    expect(onInstallRuntime).toHaveBeenCalledWith('install-torch-venv');
  });
});

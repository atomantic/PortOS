import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from '../../lib/router/index.js';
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

  it('renders a clickable Link to /ai/harnesses when probe action specifies a path', () => {
    render(
      <MemoryRouter>
        <ImageGenHeader
          status={{
            ready: false,
            unknown: false,
            value: {
              mode: 'agy',
              reason: 'Agy is not installed on this machine. Install it under Models → Harnesses, or choose another provider.',
              action: { label: 'Open Models → Harnesses', path: '/ai/harnesses' },
            },
          }}
          backends={{ available: [] }}
          remix={{}}
          actions={{ onOpenSettings: vi.fn(), onRefresh: vi.fn() }}
        />
      </MemoryRouter>,
    );

    const alert = screen.getByRole('alert');
    const link = within(alert).getByRole('link', { name: 'Open Models → Harnesses' });
    expect(link).toHaveAttribute('href', '/ai/harnesses');
    expect(link).toHaveClass('min-h-[44px]');
  });

  it('renders a settings button inside the alert when probe action targets settings', () => {
    const onOpenSettings = vi.fn();
    render(
      <ImageGenHeader
        status={{
          ready: false,
          unknown: false,
          value: {
            mode: 'grok',
            reason: 'Grok could not be started on this machine. Check its path in Media Gen Settings.',
            action: { label: 'Open Media Gen Settings', target: 'settings' },
          },
        }}
        backends={{ available: [] }}
        remix={{}}
        actions={{ onOpenSettings, onRefresh: vi.fn() }}
      />,
    );

    const alert = screen.getByRole('alert');
    const actionBtn = within(alert).getByRole('button', { name: 'Open Media Gen Settings' });
    expect(actionBtn).toHaveClass('min-h-[44px]');
    fireEvent.click(actionBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('derives the ready badge fallback label from the shared backend registry', () => {
    render(
      <ImageGenHeader
        status={{ ready: true, value: { mode: 'agy' } }}
        backends={{ available: [] }}
        remix={{}}
        actions={{ onOpenSettings: vi.fn(), onRefresh: vi.fn() }}
      />,
    );

    expect(screen.getByText('Ready — Gemini via Agy')).toBeInTheDocument();
  });
});

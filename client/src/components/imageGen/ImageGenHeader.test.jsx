import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ImageGenHeader from './ImageGenHeader';

describe('ImageGenHeader runtime remedy', () => {
  it('offers the update on a runtime that is ready for single images only', () => {
    const onInstallRuntime = vi.fn();
    render(<ImageGenHeader
      status={{ ready: true, value: { model: 'Example model', reason: 'Reference-image editing needs a runtime update', remedy: { kind: 'install-torch-venv', label: 'Update runtime' } } }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onInstallRuntime }}
    />);

    fireEvent.click(screen.getByRole('button', { name: 'Update runtime' }));
    expect(onInstallRuntime).toHaveBeenCalledWith('install-torch-venv');
  });

  it('shows plain-language unavailability reason and keeps technicalDetail inside a collapsible disclosure', () => {
    const onOpenSettings = vi.fn();
    render(<ImageGenHeader
      status={{
        ready: false,
        value: {
          mode: 'codex',
          reason: 'Codex is not installed on this machine. Install it or choose another provider in Settings.',
          technicalDetail: 'spawn codex ENOENT',
        },
      }}
      backends={{ available: [] }}
      remix={{}}
      actions={{ onOpenSettings }}
    />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Unavailable: Codex is not installed on this machine.');
    const details = alert.querySelector('details');
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute('open');
    expect(details).toHaveTextContent('Technical details');
    expect(details).toHaveTextContent('spawn codex ENOENT');
    fireEvent.click(screen.getAllByRole('button', { name: 'Settings' })[0]);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });
});

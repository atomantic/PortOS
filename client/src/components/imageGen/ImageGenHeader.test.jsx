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
});

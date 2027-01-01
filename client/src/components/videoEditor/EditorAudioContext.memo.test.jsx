import { memo, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEditorAudio, useEditorMonitor } from '../../hooks/useEditorMonitor.js';

vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.map((panel) => <div key={panel.id}>{panel.content}</div>)}</div>,
}));

const { default: VideoEditorWorkspace } = await import('./VideoEditorWorkspace.jsx');

describe('EditorAudioContext stability', () => {
  it('preserves context identity across parent re-renders when monitor and voice state stay unchanged', () => {
    const seenContexts = [];
    const consumerRenders = vi.fn();

    const Consumer = memo(function Consumer() {
      const ctx = useEditorAudio();
      seenContexts.push(ctx);
      consumerRenders();
      return (
        <div>
          <span data-testid="muted">{ctx.monitor.muted.join(',')}</span>
          <span data-testid="solo">{ctx.monitor.solo ?? ''}</span>
          <button type="button" onClick={() => ctx.monitor.toggleMute('song')}>Toggle mute</button>
          <button type="button" onClick={() => ctx.monitor.toggleSolo('song')}>Toggle solo</button>
        </div>
      );
    });

    const stablePanels = [{ id: 'consumer', content: <Consumer /> }];
    const audioKeys = ['song', 'clips'];
    const read = vi.fn(() => ({ t: 0, playing: false }));
    const seek = vi.fn();
    const add = vi.fn();

    function Host() {
      const [tick, setTick] = useState(0);
      const monitor = useEditorMonitor('draft-1', audioKeys);
      return (
        <>
          <button type="button" onClick={() => setTick((n) => n + 1)}>Tick {tick}</button>
          <VideoEditorWorkspace
            monitor={monitor}
            recording={{
              read,
              seek,
              duration: 30,
              blocked: '',
              targetBlocked: '',
              keepOriginal: true,
              prepare: () => {},
              add,
            }}
            panels={stablePanels}
          />
        </>
      );
    }

    render(<Host />);
    expect(consumerRenders).toHaveBeenCalledTimes(1);
    const initialCtx = seenContexts[0];

    // Simulate 5 whole-second parent ticks with fresh inline recording objects and callbacks.
    for (let i = 0; i < 5; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: /^Tick/ }));
    }
    expect(consumerRenders).toHaveBeenCalledTimes(1);
    expect(seenContexts).toHaveLength(1);

    // Mutating monitor state updates the context and re-renders the consumer.
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Toggle mute' }));
    });
    expect(consumerRenders).toHaveBeenCalledTimes(2);
    expect(seenContexts[1]).not.toBe(initialCtx);
    expect(screen.getByTestId('muted')).toHaveTextContent('song');

    // Another tick after mute stays stable again.
    fireEvent.click(screen.getByRole('button', { name: /^Tick/ }));
    expect(consumerRenders).toHaveBeenCalledTimes(2);

    // Toggling solo updates the context and consumer.
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Toggle solo' }));
    });
    expect(consumerRenders).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('solo')).toHaveTextContent('song');
  });
});

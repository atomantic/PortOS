import { afterEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import KeyboardHelp from './KeyboardHelp.jsx';
import { useLocalStorageBool } from '../hooks/useLocalStorageBool.js';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../lib/a11yKeyboard.js';

function MirrorControl() {
  const [enabled, , toggle] = useLocalStorageBool(SINGLE_CHAR_SHORTCUTS_KEY, true);
  return (
    <button type="button" role="switch" aria-label="Mirror toggle" aria-checked={enabled} onClick={toggle}>
      {enabled ? 'On' : 'Off'}
    </button>
  );
}

afterEach(() => {
  window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
});

describe('KeyboardHelp', () => {
  it('persists the Single-character shortcuts switch and syncs immediately with other controls', () => {
    render(
      <>
        <KeyboardHelp open setOpen={() => {}} />
        <MirrorControl />
      </>,
    );

    const dialogSwitch = screen.getByRole('switch', { name: 'Single-character shortcuts' });
    const mirrorSwitch = screen.getByRole('switch', { name: 'Mirror toggle', hidden: true });

    expect(dialogSwitch).toHaveAttribute('aria-checked', 'true');
    expect(mirrorSwitch).toHaveAttribute('aria-checked', 'true');

    fireEvent.click(dialogSwitch);
    expect(dialogSwitch).toHaveAttribute('aria-checked', 'false');
    expect(mirrorSwitch).toHaveAttribute('aria-checked', 'false');
    expect(window.localStorage.getItem(SINGLE_CHAR_SHORTCUTS_KEY)).toBe('0');
    expect(screen.getByText(/Single-character shortcuts are off/i)).toBeInTheDocument();

    fireEvent.click(mirrorSwitch);
    expect(dialogSwitch).toHaveAttribute('aria-checked', 'true');
    expect(window.localStorage.getItem(SINGLE_CHAR_SHORTCUTS_KEY)).toBe('1');
  });
});

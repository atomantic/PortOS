import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { THEME_LIST, getPairedThemeId, getThemeMeta } from '../themes/themeCatalog';

let mockTheme = THEME_LIST[0];

vi.mock('./ThemeContext', () => ({
  useThemeContext: () => ({
    theme: mockTheme,
    toggleMode: vi.fn(),
  }),
}));

import ThemeModeToggle from './ThemeModeToggle';

describe('ThemeModeToggle', () => {
  it.each(THEME_LIST)('shows paired theme title and aria-label for $id', (theme) => {
    mockTheme = theme;
    const paired = getThemeMeta(getPairedThemeId(theme.id));
    const targetMode = theme.mode === 'day' ? 'night' : 'day';

    render(<ThemeModeToggle />);
    const button = screen.getByRole('button', {
      name: `Switch to ${targetMode} theme: ${paired.label}`,
    });
    expect(button).toHaveAttribute(
      'title',
      `${theme.label} (switch to ${paired.label})`,
    );
  });
});

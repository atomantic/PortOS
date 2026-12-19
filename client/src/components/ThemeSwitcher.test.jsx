import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ThemeSwitcher from './ThemeSwitcher';

const setTheme = vi.fn();
const previewTheme = vi.fn();
const clearPreview = vi.fn();

vi.mock('./ThemeContext', async () => {
  const { THEME_LIST } = await import('../themes/portosThemes');
  return {
    useThemeContext: () => ({
      themeId: 'classic-midnight',
      theme: { id: 'classic-midnight', label: 'Classic Midnight' },
      themeList: THEME_LIST,
      setTheme,
      previewTheme,
      clearPreview,
    }),
  };
});

describe('ThemeSwitcher', () => {
  beforeEach(() => {
    setTheme.mockClear();
    previewTheme.mockClear();
    clearPreview.mockClear();
  });

  it('exposes the current theme in the full, height-constrained keyboard menu', () => {
    render(<ThemeSwitcher />);
    fireEvent.click(screen.getByRole('button', { name: /Switch theme/ }));

    const menu = screen.getByRole('menu', { name: 'Interface theme' });
    const items = within(menu).getAllByRole('menuitemradio');
    const active = items[0];
    const next = items[1];
    expect(items.length).toBeGreaterThanOrEqual(10);
    expect(menu.className).toContain('port-opaque-surface');
    expect(menu).toHaveStyle({ visibility: 'visible' });
    expect(menu.className).toContain('overflow-y-auto');
    expect(menu.style.maxHeight).toMatch(/^\d+px$/);
    expect(active).toHaveAttribute('aria-checked', 'true');
    expect(next).toHaveAttribute('aria-checked', 'false');
    expect(active).toHaveFocus();

    fireEvent.keyDown(active, { key: 'ArrowDown' });
    expect(next).toHaveFocus();
    expect(previewTheme).toHaveBeenCalledWith(next.getAttribute('data-theme-id'));
    fireEvent.keyDown(next, { key: 'ArrowUp' });
    expect(active).toHaveFocus();
    expect(clearPreview).toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Switch theme/ })).toHaveFocus();
    expect(setTheme).not.toHaveBeenCalled();
  });

  it('renders each option swatch colors and previews on hover until cancel or selection', () => {
    render(<ThemeSwitcher />);
    fireEvent.click(screen.getByRole('button', { name: /Switch theme/ }));

    const menu = screen.getByRole('menu', { name: 'Interface theme' });
    const kestrelDay = within(menu).getByRole('menuitemradio', { name: /Kestrel Dawn/ });
    const swatchStrip = kestrelDay.querySelectorAll('span[style*="background-color"]');
    expect(swatchStrip.length).toBeGreaterThanOrEqual(2);
    expect(swatchStrip[0].style.backgroundColor).toBe('#0e7c8c');
    expect(swatchStrip[1].style.backgroundColor).toBe('#b5178f');

    fireEvent.mouseEnter(kestrelDay);
    expect(previewTheme).toHaveBeenCalledWith('kestrel-neon-day');
    expect(setTheme).not.toHaveBeenCalled();

    fireEvent.mouseLeave(menu);
    expect(clearPreview).toHaveBeenCalledTimes(1);

    fireEvent.mouseEnter(kestrelDay);
    fireEvent.mouseDown(document.body);
    expect(clearPreview).toHaveBeenCalledTimes(2);
    expect(setTheme).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Switch theme/ }));
    const menuAgain = screen.getByRole('menu', { name: 'Interface theme' });
    const target = within(menuAgain).getByRole('menuitemradio', { name: /Kestrel Dawn/ });
    clearPreview.mockClear();
    fireEvent.mouseEnter(target);
    fireEvent.click(target);
    expect(setTheme).toHaveBeenCalledWith('kestrel-neon-day');
    expect(clearPreview).not.toHaveBeenCalled();
  });

  it('keeps 44px mobile touch target while compact on desktop', () => {
    render(<ThemeSwitcher />);
    const button = screen.getByRole('button', { name: /Switch theme/ });
    expect(button.className).toContain('min-w-[44px]');
    expect(button.className).toContain('min-h-[44px]');
    expect(button.className).toContain('lg:min-w-0');
    expect(button.className).toContain('lg:min-h-0');
  });
});

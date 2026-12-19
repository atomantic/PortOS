// Switches between day and night themes with optional className.

import { Moon, Sun } from './icons';
import { useThemeContext } from './ThemeContext';
import { getPairedThemeId, getThemeMeta } from '../themes/themeCatalog';

export default function ThemeModeToggle({ className = '' }) {
  const { theme, toggleMode } = useThemeContext();
  const isDay = theme?.mode === 'day';
  const Icon = isDay ? Sun : Moon;
  const pairedId = theme?.id ? getPairedThemeId(theme.id) : null;
  const pairedTheme = pairedId && pairedId !== theme.id ? getThemeMeta(pairedId) : null;
  const targetMode = isDay ? 'night' : 'day';
  const title = pairedTheme
    ? `${theme.label} (switch to ${pairedTheme.label})`
    : `${theme?.label ?? 'Theme'}`;
  const ariaLabel = pairedTheme
    ? `Switch to ${targetMode} theme: ${pairedTheme.label}`
    : 'Toggle day/night mode';
  return (
    <button
      type="button"
      onClick={toggleMode}
      title={title}
      aria-label={ariaLabel}
      className={`inline-flex items-center justify-center min-w-[44px] min-h-[44px] pointer-fine:lg:min-w-0 pointer-fine:lg:min-h-0 lg:p-1.5 rounded-lg text-gray-500 hover:text-port-accent transition-colors ${className}`}
    >
      <Icon size={18} aria-hidden="true" />
    </button>
  );
}

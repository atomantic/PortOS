import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AGENT_STATES } from './constants';
import { chipColors, contrastRatio, parseColor, SURFACES } from '../../lib/chipContrast';
import StateLabel from './StateLabel';

let activeMode = 'night';

vi.mock('../ThemeContext', () => ({
  useThemeContext: () => ({ theme: { mode: activeMode } }),
}));

describe('StateLabel', () => {
  beforeEach(() => {
    activeMode = 'night';
  });

  it.each(['day', 'night'])('grades all 7 AGENT_STATES to clear WCAG AA contrast on %s themes', (mode) => {
    activeMode = mode;
    for (const [stateKey, config] of Object.entries(AGENT_STATES)) {
      const { container, unmount } = render(<StateLabel state={stateKey} />);
      const label = screen.getByText(config.label);
      expect(label.getAttribute('class')).toContain('text-port-text');
      expect(label.getAttribute('class')).not.toContain('text-gray-100');

      const pill = container.firstChild;
      const expected = chipColors(config.color, mode);
      const renderedColor = parseColor(pill.style.borderColor);
      expect(renderedColor).toEqual(parseColor(expected.color));
      expect(contrastRatio(renderedColor, SURFACES[mode])).toBeGreaterThanOrEqual(4.5);
      unmount();
    }
  });

  it('uses graded border color and text-port-text in compact mode', () => {
    activeMode = 'day';
    const { container } = render(<StateLabel state="thinking" compact />);
    const label = screen.getByText(AGENT_STATES.thinking.label);
    expect(label.getAttribute('class')).toContain('text-port-text');

    const pill = container.firstChild;
    const renderedColor = parseColor(pill.style.borderColor);
    expect(renderedColor).not.toEqual(parseColor(AGENT_STATES.thinking.color));
    expect(contrastRatio(renderedColor, SURFACES.day)).toBeGreaterThanOrEqual(4.5);
  });

  it('preserves raw hex colors in AGENT_STATES for three.js avatar consumers', () => {
    for (const config of Object.values(AGENT_STATES)) {
      expect(config.color).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });
});

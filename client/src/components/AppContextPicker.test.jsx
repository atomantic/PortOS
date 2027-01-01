import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import AppContextPicker from './AppContextPicker';

const apps = [
  { id: 'live', name: 'critical-mass', archived: false },
  { id: 'old', name: 'Critical Mass', archived: true },
];

const optionNames = () => screen.getAllByRole('option').map(o => o.textContent);

describe('AppContextPicker', () => {
  afterEach(cleanup);

  it('hides archived apps so they do not duplicate the live app', () => {
    render(<AppContextPicker apps={apps} value="" showRepoPath={false} />);
    expect(optionNames()).toEqual(['PortOS (default)', 'critical-mass']);
  });

  it('keeps an archived app that is the current selection', () => {
    render(<AppContextPicker apps={apps} value="old" showRepoPath={false} />);
    expect(optionNames()).toContain('Critical Mass');
  });

  it('renders the custom app icon asset when appIconPath is present on the picker projection', () => {
    render(
      <AppContextPicker
        apps={[{ id: 'live', name: 'critical-mass', archived: false, appIconPath: '/example/icon.png', repoPath: '/example/repo' }]}
        value="live"
      />
    );
    const img = screen.getByRole('img', { name: 'critical-mass' });
    expect(img.tagName).toBe('IMG');
    expect(img).toHaveAttribute('src', expect.stringMatching(/\/api\/apps\/live\/icon$/));
  });

  it('falls back to the generic SVG icon when appIconPath is absent', () => {
    const { container } = render(
      <AppContextPicker
        apps={[{ id: 'live', name: 'critical-mass', archived: false }]}
        value="live"
      />
    );
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('img', { name: 'critical-mass' }).tagName).toBe('SPAN');
  });
});

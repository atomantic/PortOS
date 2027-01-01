// Shared by suites whose lists repeat the same buttons on every row: each button
// needs its own accessible name, and the name must start with the visible text so
// voice control can target it (WCAG 2.5.3).
import { screen } from '@testing-library/react';
import { expect } from 'vitest';

export function expectDistinctButtonNames() {
  const buttons = screen.getAllByRole('button').map((button) => ({
    text: button.textContent.trim(), name: button.getAttribute('aria-label') || button.textContent.trim(),
  }));
  const names = buttons.map(({ name }) => name);
  expect(names.filter((name, index) => names.indexOf(name) !== index)).toEqual([]);
  expect(buttons.filter(({ text, name }) => !name.startsWith(text))).toEqual([]);
}

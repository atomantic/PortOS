import { describe, it, expect, vi } from 'vitest';
import { render, screen, within, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import ProviderModelAccess from './ProviderModelAccess';

const CATALOG = ['alpha/one', 'beta/two', 'gamma/three', 'meta/four'];

const renderEditor = (props = {}) => render(
  <>
    <ProviderModelAccess
      catalog={CATALOG}
      value={{ mode: 'allow', patterns: [] }}
      onChange={vi.fn()}
      configuredModels={[]}
      {...props}
    />
    <button type="button">After the list</button>
  </>
);

// Stateful wrapper so toggles and bulk actions re-render the editor the way the drawer does.
const Stateful = ({ initial, catalog = CATALOG, onChange }) => {
  const [value, setValue] = useState(initial);
  return (
    <ProviderModelAccess
      catalog={catalog}
      value={value}
      onChange={(next) => { onChange?.(next); setValue(next); }}
      configuredModels={[]}
    />
  );
};

const group = () => screen.getByRole('group', { name: /catalog models/i });
const rows = () => within(group()).getAllByRole('button');
const tabStops = () => rows().filter(row => row.tabIndex === 0);

describe('ProviderModelAccess catalog list', () => {
  it('is one Tab stop with a single roving tabIndex row on mount', () => {
    renderEditor();
    expect(tabStops()).toHaveLength(1);
    expect(tabStops()[0]).toBe(rows()[0]);
    expect(rows().filter(row => row.tabIndex === -1)).toHaveLength(CATALOG.length - 1);
  });

  it('moves the Tab stop with Tab and leaves the list on the next Tab', async () => {
    const user = userEvent.setup();
    renderEditor();
    screen.getByRole('button', { name: 'Clear' }).focus();

    await user.tab();
    expect(document.activeElement).toBe(rows()[0]);

    await user.tab();
    expect(screen.getByRole('button', { name: 'After the list' })).toHaveFocus();
  });

  it('moves focus with ArrowDown, ArrowUp, Home and End without toggling selection', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({ onChange });
    act(() => rows()[0].focus());

    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows()[1]);
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    expect(document.activeElement).toBe(rows()[3]);
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toBe(rows()[3]);
    await user.keyboard('{ArrowUp}');
    expect(document.activeElement).toBe(rows()[2]);
    await user.keyboard('{Home}');
    expect(document.activeElement).toBe(rows()[0]);
    await user.keyboard('{End}');
    expect(document.activeElement).toBe(rows()[3]);

    expect(onChange).not.toHaveBeenCalled();
  });

  it('toggles the focused model with Enter and Space', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderEditor({ onChange });
    act(() => rows()[0].focus());
    await user.keyboard('{ArrowDown}');
    const focused = document.activeElement;
    const model = focused.dataset.model;

    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ patterns: [model] }));

    await user.keyboard(' ');
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('keeps one Tab stop when the remembered model drops out of a catalog refresh', async () => {
    const user = userEvent.setup();
    const { rerender } = renderEditor();
    act(() => rows()[0].focus());
    await user.keyboard('{ArrowDown}{ArrowDown}');
    const remembered = document.activeElement.dataset.model;
    expect(tabStops()[0].dataset.model).toBe(remembered);

    const refreshed = CATALOG.filter(model => model !== remembered);
    rerender(
      <>
        <ProviderModelAccess
          catalog={refreshed}
          value={{ mode: 'allow', patterns: [] }}
          onChange={vi.fn()}
          configuredModels={[]}
        />
        <button type="button">After the list</button>
      </>
    );

    expect(tabStops()).toHaveLength(1);
    expect(tabStops()[0]).toBe(rows()[0]);
    expect(rows()).toHaveLength(refreshed.length);
  });

  it('announces the visible and hidden count in a status region as selection changes', () => {
    render(<Stateful initial={{ mode: 'allow', patterns: [] }} />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('No patterns yet');

    fireEvent.click(rows()[0]);
    expect(screen.getByRole('status')).toBe(status);
    expect(status).toHaveTextContent('Showing 1 of 4 models (3 hidden).');

    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(status).toHaveTextContent('Showing 4 of 4 models (0 hidden).');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(status).toHaveTextContent('No patterns yet');
  });

  it('marks glob-matched rows with visually hidden text and hides decorative icons', () => {
    render(<Stateful initial={{ mode: 'allow', patterns: ['meta/*'] }} />);
    const globRow = rows().find(row => row.dataset.model === 'meta/four');
    expect(globRow).toHaveTextContent('(matched by a pattern)');
    const icons = globRow.querySelectorAll('svg');
    expect(icons.length).toBeGreaterThan(0);
    icons.forEach(icon => expect(icon).toHaveAttribute('aria-hidden', 'true'));

    const plainRow = rows().find(row => row.dataset.model === 'alpha/one');
    expect(plainRow).not.toHaveTextContent('matched by a pattern');
  });
});

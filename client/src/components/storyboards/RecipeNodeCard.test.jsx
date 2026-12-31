// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

describe('RecipeNodeCard platform shortcut label', () => {
  afterEach(() => {
    cleanup();
    vi.doUnmock('../../lib/platform.js');
    vi.resetModules();
  });

  it.each([
    ['non-Mac', { isMac: false, modKey: 'Ctrl' }, 'Ctrl+D'],
    ['Mac', { isMac: true, modKey: '⌘' }, '⌘D'],
  ])('formats the Duplicate menu shortcut for %s platforms', async (_label, platformMock, expectedShortcut) => {
    vi.resetModules();
    vi.doMock('../../lib/platform.js', () => platformMock);
    const { default: RecipeNodeCard } = await import('./RecipeNodeCard.jsx');
    render(
      <RecipeNodeCard
        node={{ id: 'n1', type: 'text', title: 'Prompt' }}
        onDuplicate={vi.fn()}
        onDelete={vi.fn()}
      >
        <div>Body</div>
      </RecipeNodeCard>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Prompt actions' }));
    expect(screen.getByRole('menuitem', { name: /Duplicate/ })).toHaveTextContent(expectedShortcut);
  });
});

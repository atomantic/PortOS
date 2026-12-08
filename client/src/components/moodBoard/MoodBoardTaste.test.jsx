import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import MoodBoardTaste, { MoodBoardDesignDemo, tasteSampleIsStale } from './MoodBoardTaste';

beforeEach(() => {
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 800 });
});

const demo = '<!doctype html><html><head></head><body><div class="taste-root">CORE</div></body></html>';

describe('MoodBoardDesignDemo', () => {
  it('shows the page in a sandbox that cannot run scripts', () => {
    render(<MoodBoardDesignDemo board={{ taste: { demoHtml: demo, feels: 'phosphor on glass' }, items: [] }} />);
    const frame = screen.getByTitle('Design demo');
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('srcdoc')).toContain('CORE');
    expect(frame.getAttribute('srcdoc')).toContain("default-src 'none'");
    expect(screen.getByText('phosphor on glass')).toBeInTheDocument();
  });

  it('renders nothing until a demo exists', () => {
    const { container } = render(<MoodBoardDesignDemo board={{ items: [] }} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('MoodBoardTaste', () => {
  it('describes the design demo before one has been built', () => {
    render(<MoodBoardTaste board={{ items: [] }} extracting={false} extractTaste={() => {}} busy={false} />);
    expect(screen.getByRole('button', { name: 'Extract taste' })).toBeEnabled();
    expect(screen.getByText(/reference kit from the pins/)).toBeInTheDocument();
  });

  it('points at the demo once it is saved', () => {
    render(<MoodBoardTaste board={{ taste: { demoHtml: demo, feels: 'phosphor' }, items: [] }} extracting={false} extractTaste={() => {}} busy={false} />);
    expect(screen.getByRole('button', { name: 'Extract taste again' })).toBeEnabled();
    expect(screen.getByText(/above the pins/)).toBeInTheDocument();
  });
});

describe('tasteSampleIsStale', () => {
  it('ignores unsampled pins that were already on the board and notices a new one', () => {
    const taste = { imageItemIds: ['a', 'b'], sourceItemIds: ['a'] };
    expect(tasteSampleIsStale({
      taste,
      items: [{ id: 'a', type: 'image' }, { id: 'b', type: 'image' }],
    })).toBe(false);
    expect(tasteSampleIsStale({
      taste,
      items: [{ id: 'a', type: 'image' }, { id: 'b', type: 'image' }, { id: 'c', type: 'image' }],
    })).toBe(true);
  });
});

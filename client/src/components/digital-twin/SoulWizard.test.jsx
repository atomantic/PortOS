import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('../ui/Toast');

import SoulWizard from './SoulWizard';

const stepDots = () => screen.getAllByRole('button', { name: /^Go to step \d+: / });

describe('SoulWizard step indicators', () => {
  it('names every step dot with its number and title', () => {
    render(<SoulWizard onComplete={vi.fn()} onCancel={vi.fn()} />);
    const dots = stepDots();
    expect(dots.length).toBeGreaterThan(1);
    dots.forEach((dot, index) => {
      expect(dot.getAttribute('aria-label')).toMatch(new RegExp(`^Go to step ${index + 1}: .+`));
    });
  });

  it('marks only the active step with aria-current="step"', () => {
    render(<SoulWizard onComplete={vi.fn()} onCancel={vi.fn()} />);
    const current = () => stepDots().map((d) => d.getAttribute('aria-current'));
    expect(current()).toEqual(['step', ...stepDots().slice(1).map(() => null)]);

    fireEvent.click(stepDots()[2]);
    expect(current()[2]).toBe('step');
    expect(current()[0]).toBeNull();
  });
});

describe('SoulWizard step focus', () => {
  const fillFirstField = () => fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'x' } });

  it('leaves focus alone on mount and moves it to the new step heading on Next and Back', () => {
    render(<SoulWizard onComplete={vi.fn()} onCancel={vi.fn()} />);
    expect(document.activeElement).toBe(document.body);

    fillFirstField();
    fireEvent.click(screen.getByRole('button', { name: /Next/ }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Core Values' }));

    fireEvent.click(screen.getByRole('button', { name: /Back/ }));
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Identity Basics' }));
  });

  it('announces only steps with entered answers as completed, regardless of position', () => {
    render(<SoulWizard onComplete={vi.fn()} onCancel={vi.fn()} />);
    const labels = () => stepDots().map((d) => d.getAttribute('aria-label'));

    // Skipping ahead without answering marks nothing completed.
    fireEvent.click(stepDots()[2]);
    expect(labels().filter((l) => l.endsWith('(completed)'))).toEqual([]);

    // Answer step 3, then go back: step 3 stays completed, the skipped steps do not.
    fillFirstField();
    fireEvent.click(stepDots()[0]);
    expect(labels()[2]).toMatch(/\(completed\)$/);
    expect(labels()[1]).not.toMatch(/completed/);
    expect(labels()[0]).not.toMatch(/completed/);
  });
});

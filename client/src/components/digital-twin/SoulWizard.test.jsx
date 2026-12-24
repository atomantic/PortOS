import { describe, it, expect, vi } from 'vitest';
import { render as renderView, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../ui/Toast');
vi.mock('../../services/apiDigitalTwin.js', () => ({ createDigitalTwinDocument: vi.fn(async () => ({})) }));

import toast from '../ui/Toast';
import { Link, MemoryRouter, Route, Routes } from '../../lib/router/index.js';
import SoulWizard from './SoulWizard';
import { createDigitalTwinDocument } from '../../services/apiDigitalTwin.js';

const render = (ui) => renderView(ui, { wrapper: MemoryRouter });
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

describe('SoulWizard document', () => {
  it('writes the identity lines in the form the avatar bio reads, leaving out blank ones', async () => {
    const onComplete = vi.fn();
    render(<SoulWizard onComplete={onComplete} onCancel={vi.fn()} />);
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'Ada Lumen' } });
    fireEvent.click(stepDots().at(-1));
    fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'No spam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Soul' }));

    await waitFor(() => expect(onComplete).toHaveBeenCalled());
    const { content } = createDigitalTwinDocument.mock.calls[0][0];
    expect(content).toContain('**Name:** Ada Lumen\n');
    expect(content).not.toContain('**Role');
    expect(content).not.toContain('Not specified');
    expect(content).not.toMatch(/Preferred Tone|Risk Tolerance/);
  });
});

it('asks before Skip or a link drops typed answers, and says why a soul document was not created', async () => {
  createDigitalTwinDocument.mockRejectedValueOnce(new Error('Document SOUL.md already exists'));
  const onCancel = vi.fn();
  renderView(
    <MemoryRouter initialEntries={['/twin']}>
      <Link to="/other">Leave</Link>
      <Routes>
        <Route path="/twin" element={<SoulWizard onComplete={vi.fn()} onCancel={onCancel} />} />
        <Route path="/other" element={<p>Other page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
  click('Skip for now');
  expect(onCancel).toHaveBeenCalledTimes(1);

  fireEvent.click(stepDots().at(-1));
  fireEvent.change(screen.getAllByRole('textbox')[0], { target: { value: 'No spam' } });
  click('Create Soul');
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not create the soul document: Document SOUL.md already exists'));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create Soul' })).toBeEnabled());
  click('Skip for now');
  click('Keep editing');
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(screen.getAllByRole('textbox')[0]).toHaveValue('No spam');
  fireEvent.click(screen.getByRole('link', { name: 'Leave' }));
  click('Discard');
  expect(await screen.findByText('Other page')).toBeInTheDocument();
});

import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import JobPromptOverrideBanner from './JobPromptOverrideBanner';
import JobDetailsPanel from './JobDetailsPanel';

vi.mock('./JobNotepad', () => ({ default: () => null }));

const deleteConfirmation = { isConfirming: () => false, requestDelete: () => {}, cancelDelete: () => {}, confirmDelete: () => {} };
const baseJob = { id: 'job-1', type: 'agent', name: 'J', description: 'd', promptTemplate: 'own prompt', createdAt: '2026-01-01T00:00:00Z' };

describe('JobPromptOverrideBanner', () => {
  it('renders only for a job with an active override, linking to the skill', () => {
    const { rerender } = render(<MemoryRouter><JobPromptOverrideBanner job={{ ...baseJob, promptOverride: false }} /></MemoryRouter>);
    expect(screen.queryByText(/runs the markdown override/)).toBeNull();

    rerender(<MemoryRouter><JobPromptOverrideBanner job={{ ...baseJob, promptOverride: true, promptOverrideSkill: 'datadog-error-monitor' }} /></MemoryRouter>);
    expect(screen.getByText(/This job runs the markdown override, not the prompt below/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open the override/ }).getAttribute('href')).toBe('/prompts/job-skills?skill=datadog-error-monitor');
  });

  it('says an unusable override is ignored and the job prompt runs', () => {
    render(<MemoryRouter><JobPromptOverrideBanner job={{ ...baseJob, promptOverride: true, promptOverrideUnusable: true, promptOverrideSkill: 'datadog-error-monitor' }} /></MemoryRouter>);
    expect(screen.getByText(/has no "## Prompt Template" section, so it is being ignored/)).toBeTruthy();
    expect(screen.queryByText(/runs the markdown override/)).toBeNull();
  });

  it('shows the prompt that actually runs in the job details', () => {
    const job = { ...baseJob, promptOverride: true, promptOverrideSkill: 'datadog-error-monitor', effectivePrompt: 'override prompt text' };
    render(<MemoryRouter><JobDetailsPanel job={job} recordLabel="J" providers={[]} onDelete={() => {}} deleteConfirmation={deleteConfirmation} /></MemoryRouter>);
    expect(screen.getByText('override prompt text')).toBeTruthy();
    expect(screen.queryByText('own prompt')).toBeNull();
  });

  it('shows the job own prompt and no banner without an override', () => {
    render(<MemoryRouter><JobDetailsPanel job={{ ...baseJob, promptOverride: false }} recordLabel="J" providers={[]} onDelete={() => {}} deleteConfirmation={deleteConfirmation} /></MemoryRouter>);
    expect(screen.getByText('own prompt')).toBeTruthy();
    expect(screen.queryByText(/runs the markdown override/)).toBeNull();
  });
});

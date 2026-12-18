import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import PlaygroundResults from './PlaygroundResults';

const renderCompare = (result) => render(
  <PlaygroundResults
    activeMode="compare"
    streamingChat={null}
    chatResults={[]}
    compareResult={{ results: [{ backend: 'ollama', modelId: 'm1', text: 'Answer.', ...result }] }}
    backendLabel={(b) => b}
  />,
);

describe('PlaygroundResults ResultPanel', () => {
  it('keeps reasoning in a collapsible Thinking section after the run completes', () => {
    const { container } = renderCompare({ reasoning: 'step by step', timings: {} });
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('Thinking');
    expect(details.textContent).toContain('step by step');
  });

  it('renders no Thinking section without reasoning', () => {
    const { container } = renderCompare({ timings: {} });
    expect(container.querySelector('details')).toBeNull();
  });

  it('shows tok/s as the primary speed, flagging estimates', () => {
    renderCompare({ timings: { tokensPerSecond: 42.5, tokensEstimated: false, charsPerSecond: 0.5 } });
    expect(screen.getByText('42.5 tok/s')).toBeTruthy();
  });

  it('labels estimated token rates', () => {
    renderCompare({ timings: { tokensPerSecond: 12.34, tokensEstimated: true } });
    expect(screen.getByText('12.3 tok/s (est.)')).toBeTruthy();
  });

  it('falls back to chars/s when no token rate exists', () => {
    renderCompare({ timings: { tokensPerSecond: null, charsPerSecond: 20 } });
    expect(screen.getByText('20.0 chars/s')).toBeTruthy();
  });
});

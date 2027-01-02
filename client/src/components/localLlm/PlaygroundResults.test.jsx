import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import PlaygroundResults from './PlaygroundResults';

const renderCompare = (result, extraProps = {}) => render(
  <PlaygroundResults
    activeMode="compare"
    streamingChat={null}
    chatResults={[]}
    compareResult={result === null ? null : { results: [{ backend: 'ollama', modelId: 'm1', text: 'Answer.', ...result }] }}
    backendLabel={(b) => (b === 'ollama' ? 'Ollama' : b)}
    {...extraProps}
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

describe('PlaygroundResults compare loading and error states', () => {
  const targets = [
    { backend: 'ollama', modelId: 'llama3.2:latest' },
    { backend: 'mtplx', modelId: 'qwen-7b' },
  ];

  it('renders a compare loading panel with spinner, model count, execution mode, and submitted targets', () => {
    renderCompare(null, {
      compareRun: { targets, mode: 'parallel', blind: false },
    });

    expect(screen.getByText('Comparing 2 models')).toBeInTheDocument();
    expect(screen.getByText(/Parallel/)).toBeInTheDocument();
    expect(screen.getByText('Running')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.getByText('llama3.2:latest')).toBeInTheDocument();
    expect(screen.getByText('qwen-7b')).toBeInTheDocument();
    expect(screen.queryByText('Select one or more models and run the same prompt through them.')).not.toBeInTheDocument();
  });

  it('keeps blind compare loading anonymous without model IDs or backend labels', () => {
    const { container } = renderCompare(null, {
      compareRun: { targets, mode: 'round-robin', blind: true },
    });

    expect(screen.getByText('Running blind comparison across 2 models')).toBeInTheDocument();
    expect(screen.getByText(/Round robin/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/llama3\.2|qwen-7b|ollama|mtplx/i);
  });

  it('renders an inline alert with retry when compareError is set and compareResult is null', () => {
    const onRetryCompare = vi.fn();
    renderCompare(null, {
      compareError: 'Request timed out after 5 minutes',
      onRetryCompare,
    });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('Comparison failed');
    expect(alert).toHaveTextContent('Request timed out after 5 minutes');
    fireEvent.click(screen.getByRole('button', { name: 'Retry comparison' }));
    expect(onRetryCompare).toHaveBeenCalledTimes(1);
  });
});

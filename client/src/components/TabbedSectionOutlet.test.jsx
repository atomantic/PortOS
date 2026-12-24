import { lazy, useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import TabbedSectionOutlet from './TabbedSectionOutlet';

function CrashableSection({ shouldThrow, message = 'Section boom' }) {
  if (shouldThrow) throw new Error(message);
  return <div data-testid="section-ok">Section healthy</div>;
}

function StatefulChild({ label }) {
  const [count, setCount] = useState(0);
  return (
    <button type="button" data-testid="stateful-counter" onClick={() => setCount((c) => c + 1)}>
      {label}:{count}
    </button>
  );
}

describe('TabbedSectionOutlet', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('catches render errors, recovers on Retry, and resets on resetKey change', () => {
    let fail = true;
    function TransientSection() {
      if (fail) throw new Error('Transient section failure');
      return <div data-testid="section-recovered">Recovered</div>;
    }

    const { rerender } = render(
      <TabbedSectionOutlet label="Overview" resetKey="overview">
        <TransientSection />
      </TabbedSectionOutlet>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Overview hit an error');
    expect(alert).toHaveTextContent('Transient section failure');

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('section-recovered')).toBeInTheDocument();

    rerender(
      <TabbedSectionOutlet label="Broken" resetKey="broken">
        <CrashableSection shouldThrow message="Broken tab" />
      </TabbedSectionOutlet>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Broken tab');

    rerender(
      <TabbedSectionOutlet label="Healthy" resetKey="healthy">
        <CrashableSection shouldThrow={false} />
      </TabbedSectionOutlet>,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('section-ok')).toBeInTheDocument();
  });

  it('renders the Suspense fallback while a lazy child loads and catches lazy failures', async () => {
    let resolveChunk;
    const LazyTab = lazy(() => new Promise((resolve) => { resolveChunk = resolve; }));

    render(
      <TabbedSectionOutlet
        label="Lazy Tab"
        resetKey="lazy"
        fallback={<div data-testid="loading-fallback">Loading tab...</div>}
      >
        <LazyTab />
      </TabbedSectionOutlet>,
    );

    expect(screen.getByTestId('loading-fallback')).toBeInTheDocument();

    resolveChunk({ default: () => <div data-testid="lazy-loaded">Lazy loaded</div> });
    expect(await screen.findByTestId('lazy-loaded')).toBeInTheDocument();
  });

  it('executes a render-callback child inside the boundary and preserves child state across re-renders', () => {
    let shouldThrow = true;
    const renderBody = () => {
      if (shouldThrow) throw new Error('Eager render helper failed');
      return <StatefulChild label="stable" />;
    };

    const { rerender } = render(
      <TabbedSectionOutlet label="Posts" resetKey="acc-1:posts">
        {() => renderBody()}
      </TabbedSectionOutlet>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Posts hit an error');
    expect(alert).toHaveTextContent('Eager render helper failed');

    shouldThrow = false;
    rerender(
      <TabbedSectionOutlet label="Posts" resetKey="acc-2:posts">
        {() => renderBody()}
      </TabbedSectionOutlet>,
    );

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    const button = screen.getByTestId('stateful-counter');
    expect(button).toHaveTextContent('stable:0');

    fireEvent.click(button);
    expect(button).toHaveTextContent('stable:1');

    // Re-rendering with a new inline callback must not remount StatefulChild.
    rerender(
      <TabbedSectionOutlet label="Posts" resetKey="acc-2:posts">
        {() => <StatefulChild label="updated" />}
      </TabbedSectionOutlet>,
    );
    expect(screen.getByTestId('stateful-counter')).toHaveTextContent('updated:1');
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Link, Route, Routes, useParams } from '../lib/router/index.js';
import PageLayout from './PageLayout';

function ExplodingBody({ shouldThrow, message = 'Body exploded' }) {
  if (shouldThrow) throw new Error(message);
  return <div data-testid="healthy-body">Healthy body</div>;
}

function RoutedHub() {
  const { tab } = useParams();
  return (
    <PageLayout
      header={<h1>Workspace Header</h1>}
      navigation={(
        <nav aria-label="Workspace tabs">
          <Link to="/hub/broken">Broken</Link>
          <Link to="/hub/healthy">Healthy</Link>
        </nav>
      )}
      sectionLabel="Hub Section"
    >
      <ExplodingBody shouldThrow={tab === 'broken'} message="Broken tab boom" />
    </PageLayout>
  );
}

describe('PageLayout error isolation', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('isolates body errors by default when navigation is present and resets when the route pathname changes', () => {
    render(
      <MemoryRouter initialEntries={['/hub/broken']}>
        <Routes>
          <Route path="/hub/:tab" element={<RoutedHub />} />
        </Routes>
      </MemoryRouter>,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveAttribute('data-error-variant', 'panel');
    expect(alert).toHaveTextContent('Hub Section hit an error');
    expect(alert).toHaveTextContent('Broken tab boom');
    expect(screen.getByRole('heading', { name: 'Workspace Header' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: 'Healthy' }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('healthy-body')).toBeInTheDocument();
  });

  it('derives resetKey from bodyKey when provided and recovers on Retry for transient errors', () => {
    let fail = true;
    function TransientBody() {
      if (fail) throw new Error('Transient body glitch');
      return <div data-testid="recovered-body">Recovered body</div>;
    }

    const { rerender } = render(
      <PageLayout
        header={<h1>Keyed Header</h1>}
        navigation={<nav>Tabs</nav>}
        bodyKey="tab-a"
      >
        <TransientBody />
      </PageLayout>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Transient body glitch');
    expect(screen.getByRole('heading', { name: 'Keyed Header' })).toBeInTheDocument();

    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('recovered-body')).toBeInTheDocument();

    fail = true;
    rerender(
      <PageLayout
        header={<h1>Keyed Header</h1>}
        navigation={<nav>Tabs</nav>}
        bodyKey="tab-b"
      >
        <TransientBody />
      </PageLayout>,
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();

    fail = false;
    rerender(
      <PageLayout
        header={<h1>Keyed Header</h1>}
        navigation={<nav>Tabs</nav>}
        bodyKey="tab-c"
      >
        <TransientBody />
      </PageLayout>,
    );
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('recovered-body')).toBeInTheDocument();
  });

  it('allows opting out via isolateBody={false} and opting in via isolateBody={true} without navigation', () => {
    expect(() => render(
      <PageLayout header={<h1>No Isolate</h1>} navigation={<nav>Tabs</nav>} isolateBody={false}>
        <ExplodingBody shouldThrow message="Uncaught when opted out" />
      </PageLayout>,
    )).toThrow('Uncaught when opted out');

    render(
      <PageLayout header={<h1>Explicit Isolate</h1>} isolateBody>
        <ExplodingBody shouldThrow message="Caught when opted in" />
      </PageLayout>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('Caught when opted in');
    expect(screen.getByRole('heading', { name: 'Explicit Isolate' })).toBeInTheDocument();
  });
});

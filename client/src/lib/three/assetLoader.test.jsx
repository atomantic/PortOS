import { Component, Suspense } from 'react';
import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearAsset, preloadAsset, useLoadedAsset } from './assetLoader.js';

// A loader whose requests the test settles by hand.
const requests = [];
class ExampleLoader {
  constructor() { this.configured = 0; }
  load(url, onLoad, _onProgress, onError) { requests.push({ url, loader: this, onLoad, onError }); }
}

class Boundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <p role="alert">{this.state.error.message}</p> : this.props.children; }
}

const configure = (loader) => { loader.configured += 1; };
function Asset({ url }) {
  return <span data-testid="asset">{useLoadedAsset(ExampleLoader, url, configure).name}</span>;
}
const view = (url, key) => (
  <Boundary key={key}>
    <Suspense fallback={<span>loading</span>}><Asset url={url} /></Suspense>
  </Boundary>
);
// A suspending render must sit in an awaited act scope for React to retry it in tests.
const mount = async (node) => {
  let result;
  await act(async () => { result = render(node); });
  return result;
};
const remount = (result, node) => act(async () => { result.rerender(node); });

beforeEach(() => {
  requests.length = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('useLoadedAsset', () => {
  it('suspends until the asset arrives and serves later mounts and preloads from the same request', async () => {
    preloadAsset(ExampleLoader, '/models/example-a.glb', configure);
    const first = await mount(view('/models/example-a.glb'));
    expect(screen.getByText('loading')).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    await act(async () => requests[0].onLoad({ name: 'example' }));
    expect(screen.getByTestId('asset')).toHaveTextContent('example');
    first.unmount();
    await mount(view('/models/example-a.glb'));
    expect(screen.getByTestId('asset')).toHaveTextContent('example');
    expect(requests).toHaveLength(1);
    expect(requests[0].loader.configured).toBe(1);
  });

  it('keeps a failed load cached as its error until the URL is cleared for a retry', async () => {
    const failing = await mount(view('/models/example-b.glb', 'first'));
    await act(async () => requests[0].onError(new Error('404 Not Found')));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load /models/example-b.glb: 404 Not Found');
    await remount(failing, view('/models/example-b.glb', 'remount'));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    clearAsset(ExampleLoader, '/models/example-b.glb');
    await remount(failing, view('/models/example-b.glb', 'retry'));
    expect(requests).toHaveLength(2);
    await act(async () => requests[1].onLoad({ name: 'recovered' }));
    expect(screen.getByTestId('asset')).toHaveTextContent('recovered');
  });

  it('lets a failed preload rest until something renders it', async () => {
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    preloadAsset(ExampleLoader, '/models/example-c.glb', configure);
    await act(async () => requests[0].onError(new Error('offline')));
    window.removeEventListener('unhandledrejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    await mount(view('/models/example-c.glb'));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load /models/example-c.glb: offline');
  });
});

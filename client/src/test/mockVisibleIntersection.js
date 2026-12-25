/** Simulate an explicit in-viewport notification for component impression tests. */
import { vi } from 'vitest';

export function mockVisibleIntersection() {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { this.callback([{ isIntersecting: true }]); }
    disconnect() {}
  });
}

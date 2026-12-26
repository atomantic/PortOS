/**
 * `installConsoleFilters()` — suppresses known-noise console strings from `console.{warn,log,debug}`
 * while keeping unexpected WebGL context-loss warnings visible in browser diagnostics.
 *
 * `withExpectedContextLoss(fn)` temporarily suppresses `'THREE.WebGLRenderer: Context Lost.'`
 * during intentional renderer teardown (such as component unmount).
 *
 * Idempotent; auto-installed on import. Imported for its side effect from `main.jsx`.
 */

const FILTER_INSTALLED = Symbol.for('portos.consoleFiltersInstalled');
const CONTEXT_LOST_MESSAGE = 'THREE.WebGLRenderer: Context Lost.';

const SUPPRESSED_MESSAGES = new Set();
let expectedContextLossDepth = 0;

function shouldSuppress(args) {
  if (args.length !== 1 || typeof args[0] !== 'string') return false;
  if (SUPPRESSED_MESSAGES.has(args[0])) return true;
  return expectedContextLossDepth > 0 && args[0] === CONTEXT_LOST_MESSAGE;
}

/** Suppresses Three.js context-lost warnings only while an intentional teardown runs. */
export function withExpectedContextLoss(fn) {
  expectedContextLossDepth += 1;
  try {
    return fn();
  } finally {
    expectedContextLossDepth = Math.max(0, expectedContextLossDepth - 1);
  }
}

export function installConsoleFilters() {
  if (console[FILTER_INSTALLED]) return;

  const originalWarn = console.warn.bind(console);
  const originalLog = console.log.bind(console);
  const originalDebug = console.debug.bind(console);

  console.warn = (...args) => {
    if (shouldSuppress(args)) return;
    originalWarn(...args);
  };

  console.log = (...args) => {
    if (shouldSuppress(args)) return;
    originalLog(...args);
  };

  console.debug = (...args) => {
    if (shouldSuppress(args)) return;
    originalDebug(...args);
  };

  Object.defineProperty(console, FILTER_INSTALLED, {
    value: true,
    configurable: false,
  });
}

installConsoleFilters();

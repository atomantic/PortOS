// Imported lazily after the browser prerequisites are present. Resolve Vite
// from the same workspace as the components under test, with the client's
// own React plugin.
export { createServer } from 'vite';
export { default as react } from '../../vite.react.js';

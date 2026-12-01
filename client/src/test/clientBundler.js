// Load the bundler from the client workspace after browser prerequisite checks.
export { build, createServer } from 'vite';
export { default as react } from '../../vite.react.js';
export { default as tailwind } from '@tailwindcss/postcss';

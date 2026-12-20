import { expect, it } from 'vitest';
import { remapFilmTakeReferences } from './filmBundleReferences.js';

it('keeps a take review word when a bundle import renames the gallery file', () => {
  const assets = new Map([['images\u0000a.png', { filename: 'imported-a.png' }]]);
  expect(remapFilmTakeReferences('[[SHOT s 2s]]\n[[TAKE a.png | Frame | approved]]', assets))
    .toBe('[[SHOT s 2s]]\n[[TAKE imported-a.png | Frame | approved]]');
});

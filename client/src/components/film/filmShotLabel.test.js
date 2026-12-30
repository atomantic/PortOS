import { expect, it } from 'vitest';
import { filmShotLabel } from './filmShotLabel.js';

it('shortens generated Music Video references and leaves authored Film IDs alone', () => {
  const imported = { sceneId: 'mvs-12345678-1234-4321-8123-123456789012', number: 5 };
  expect(filmShotLabel(imported)).toBe('5');
  expect(filmShotLabel({ ...imported, number: 6 })).toBe('6');
  expect(filmShotLabel({ ...imported, sceneId: 'mvs-entrance' })).toBe('mvs-entrance');
});

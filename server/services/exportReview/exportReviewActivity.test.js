import { expect, it } from 'vitest';
import { isExportReviewActive, withExportReviewMedia, withExportReviewRetirement } from './exportReviewActivity.js';

it('holds active review readers and refuses a review while retiring exact bytes', async () => {
  const gate = Promise.withResolvers();
  const reading = withExportReviewMedia('one', () => gate.promise);
  expect(isExportReviewActive('one')).toBe(true);
  await expect(withExportReviewRetirement('one', async () => {})).rejects.toMatchObject({ status: 409 });
  await expect(withExportReviewRetirement('other', async () => {})).resolves.toBeUndefined();
  gate.resolve();
  await reading;
  expect(isExportReviewActive('one')).toBe(false);
  await withExportReviewRetirement('one', async () => {
    await expect(withExportReviewMedia('one', async () => {})).rejects.toMatchObject({ status: 409 });
  });
  await expect(withExportReviewMedia('one', async () => 'reviewed')).resolves.toBe('reviewed');
});

/**
 * Pure row-transform tests for the media asset index logic. No I/O — these lock
 * the mediaKey vocabulary, the verbatim `data` passthrough, and the bind-safe
 * createdAt mirror that the reconcile pass and the live hook both depend on.
 */

import { describe, it, expect } from 'vitest';
import { imageToRow, videoToRow, extractImageProvenanceRefs, compactGalleryRecord, COMPACT_SOURCE_FIELDS } from './logic.js';

describe('imageToRow', () => {
  it('builds an image:<filename> row with the metadata stored verbatim', () => {
    const item = { filename: 'abc.png', prompt: 'a cat', createdAt: '2026-01-02T03:04:05.000Z', seed: 7 };
    const row = imageToRow(item);
    expect(row).toEqual({
      mediaKey: 'image:abc.png',
      kind: 'image',
      ref: 'abc.png',
      data: item,
      provenanceRefs: [],
      createdAt: '2026-01-02T03:04:05.000Z',
    });
  });
  it('falls back to `now` when createdAt is missing/invalid (bind-safe column)', () => {
    expect(imageToRow({ filename: 'x.png' }, { now: 'fb' }).createdAt).toBe('fb');
    expect(imageToRow({ filename: 'x.png', createdAt: 'not-a-date' }, { now: 'fb' }).createdAt).toBe('fb');
    // Out-of-range calendar date normalizes (Feb 31 → Mar 3) so PG accepts it.
    expect(imageToRow({ filename: 'x.png', createdAt: '2026-02-31T00:00:00.000Z' }, { now: 'fb' }).createdAt)
      .toBe('2026-03-03T00:00:00.000Z');
  });
  it('returns null when there is no usable filename', () => {
    expect(imageToRow(null)).toBeNull();
    expect(imageToRow({})).toBeNull();
    expect(imageToRow({ filename: '' })).toBeNull();
    expect(imageToRow({ filename: 123 })).toBeNull();
  });
});

describe('videoToRow', () => {
  it('builds a video:<id> row keyed on the job id, not the filename', () => {
    const entry = { id: 'job-1', filename: 'job-1.mp4', prompt: 'a ball', createdAt: '2026-01-02T03:04:05.000Z' };
    const row = videoToRow(entry);
    expect(row).toEqual({
      mediaKey: 'video:job-1',
      kind: 'video',
      ref: 'job-1',
      data: entry,
      provenanceRefs: [],
      createdAt: '2026-01-02T03:04:05.000Z',
    });
  });
  it('falls back to `now` for a missing/invalid createdAt', () => {
    expect(videoToRow({ id: 'job-2' }, { now: 'fb' }).createdAt).toBe('fb');
  });
  it('returns null when there is no usable id', () => {
    expect(videoToRow(null)).toBeNull();
    expect(videoToRow({ filename: 'x.mp4' })).toBeNull();
    expect(videoToRow({ id: '' })).toBeNull();
  });
});

describe('extractImageProvenanceRefs', () => {
  it('collects distinct filenames from all six provenance sources and ignores malformed values', () => {
    expect(extractImageProvenanceRefs({
      cleanedFrom: 'a.png', upscaledFrom: 'b.png', initImageFilename: 'c.png',
      referenceImageFilenames: ['d.png', 'a.png', '', 7, null],
      visualConditioning: { assets: [{ filename: 'e.png' }, { filename: '' }, null] },
      requestedInputImages: [{ filename: 'f.png' }, { role: 'x' }],
      omittedInputImages: [{ filename: 'ignored.png' }],
    }).sort()).toEqual(['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png']);
  });

  it('returns [] for absent or malformed containers', () => {
    expect(extractImageProvenanceRefs(null)).toEqual([]);
    expect(extractImageProvenanceRefs({
      referenceImageFilenames: { 'a.png': true }, visualConditioning: { assets: { filename: 'a.png' } }, requestedInputImages: 'a.png', cleanedFrom: 5,
    })).toEqual([]);
  });

  it('is attached by imageToRow', () => {
    expect(imageToRow({ filename: 'x.png', cleanedFrom: 'src.png' }).provenanceRefs).toEqual(['src.png']);
  });
});

describe('compact video rows keep the upload name and length', () => {
  it('carries title and durationSec so list views can label uploads', () => {
    const row = compactGalleryRecord({ id: 'v1', filename: 'v1.mp4', title: 'beach.mp4', durationSec: 3, prompt: '' });
    expect(row.title).toBe('beach.mp4');
    expect(row.durationSec).toBe(3);
    expect(COMPACT_SOURCE_FIELDS).toEqual(expect.arrayContaining(['title', 'durationSec']));
  });
});

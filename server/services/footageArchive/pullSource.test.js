import { expect, it } from 'vitest';
import { convertPublicFootageIndex } from './pullSource.js';

it('preserves searchable facts but not fabricated rights or reel timecodes', () => {
  expect(convertPublicFootageIndex([{
    title: 'Harbor', year: '1944', item: 'gov.archives.arc.123', maker: 'U.S. Navy',
    shots: [{ id: 'harbor-1', caption: 'Boats in fog', from: 60, length: 6 }, { id: '../no', length: 5 }],
  }], 3782)).toEqual([{
    id: 'harbor-1', title: 'Boats in fog', description: 'Boats in fog', collection: 'Harbor',
    year: '1944', durationSeconds: 6, rights: 'review-needed', sourceIndexed: true,
    sourceUrl: 'https://catalog.archives.gov/id/123', tags: [],
    credit: 'U.S. National Archives · U.S. Navy · gov.archives.arc.123',
  }]);
});

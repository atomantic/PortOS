/** The kinds of record that can use a catalog ingredient. Pure, so the client's usage labels can be checked against it. */

// Link rows in `catalog_ingredient_refs`.
export const REF_KINDS = Object.freeze([
  'universe',
  'series',
  'issue',
  'work',
  'creative-director',
  'music-video',
  'storyboard',
  'production-film',
]);

// Usage kinds read from a bare id another record keeps, not from a link row
// (services/catalogDB/storedIdUsages.js), so a link write never takes them.
export const STORED_ID_USAGE_KINDS = Object.freeze(['creative-commission', 'world-project']);

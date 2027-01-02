/** What Film tells the effect controls it shares with Music Video, in the shot editor and under the Timeline. */
export const FILM_EFFECT_OPTIONS = Object.freeze({
  layered: false,
  // The Film MP4 plays these as plain cuts.
  previewOnlyCuts: Object.freeze(['beat-toggle']),
  // Music Video's render ends its dissolve on the cut instead.
  dissolveTitle: 'The two shots blend, half the length on each side of the cut',
});

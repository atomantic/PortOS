/**
 * Clears a Paint or cover-art reservation whose render job the queue no longer knows.
 *
 * Shared by Music Video project reads and Film or Timeline release reads, which both persist through mutateProjectRecord.
 */
export async function reconcileInterruptedImageRenders(project) {
  let current = project;
  if (current?.publishKit?.youtubeThumbnail?.pending) {
    const { reconcileInterruptedYoutubeThumbnail } = await import('./youtubeThumbnail.js');
    current = await reconcileInterruptedYoutubeThumbnail(current);
  }
  if (current?.publishKit?.coverArt?.pending) {
    const { reconcileInterruptedCoverArt } = await import('./coverArt.js');
    current = await reconcileInterruptedCoverArt(current);
  }
  return current;
}

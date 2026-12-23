// A review that saw only some shots or beats says which, so its verdict is not read as covering them all.
export const sampleText = (review) => {
  const [shown, count, noun] = Array.isArray(review?.shotsShown) ? [review.shotsShown, review.shotCount, 'shots'] : [review?.beatsShown, review?.beatCount, 'beats'];
  return Array.isArray(shown) && count > shown.length ? ` on ${noun} ${shown.join(', ')} of ${count}` : '';
};

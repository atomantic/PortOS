/**
 * Longest common subsequence of two lists, as matched index pairs, and the trim of their common ends.
 *
 * Shared by the client's line and word diffs and by `brain/uniteText.js`. `lcsPairs` allocates
 * (m+1)×(n+1) cells: trim first, and cap the product.
 */

// Trim the common prefix/suffix off two token arrays so only the differing middle pays for LCS.
export function trimCommonEnds(a, b) {
  let pre = 0;
  const maxPre = Math.min(a.length, b.length);
  while (pre < maxPre && a[pre] === b[pre]) pre++;
  let suf = 0;
  const maxSuf = maxPre - pre;
  while (suf < maxSuf && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return { pre, suf, aMid: a.slice(pre, a.length - suf), bMid: b.slice(pre, b.length - suf) };
}

// Returns [aIndex, bIndex] pairs (not values) so duplicate entries can't be mis-aligned.
export function lcsPairs(a, b) {
  const m = a.length, n = b.length;
  const dp = new Int32Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = 1; i <= m; i++) {
    const row = i * stride;
    const prevRow = row - stride;
    for (let j = 1; j <= n; j++) {
      dp[row + j] = a[i - 1] === b[j - 1]
        ? dp[prevRow + j - 1] + 1
        : Math.max(dp[prevRow + j], dp[row + j - 1]);
    }
  }
  const pairs = [];
  let i = m, j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) { pairs.unshift([i - 1, j - 1]); i--; j--; }
    else if (dp[(i - 1) * stride + j] >= dp[i * stride + j - 1]) i--;
    else j--;
  }
  return pairs;
}

/**
 * Checks, before any bytes are fetched, that a saved Hugging Face token exists and has accepted every gated repo a download would pull.
 *
 * Only a definite answer blocks: a missing token (no network needed) or an HTTP 401/403 on a HEAD of one file per target. A network error, timeout, 404 or 5xx is "unknown" and lets the download proceed, so the existing error handling still applies. The token is only ever sent to huggingface.co; redirects are not followed, so the CDN hop never receives it.
 */

import { buildHfAuthHeaders, buildHfResolveUrl, HF_REPO_ID_RE } from '../lib/huggingfaceLora.js';

const HF_ACCESS_TIMEOUT_MS = 8000;

// A repo with no `only` list has no file to name, so probe its README; a repo without one reads as unknown.
const PROBE_FALLBACK_FILE = 'README.md';

const hfPageUrl = (repo) => `https://huggingface.co/${repo}`;

const blocked = (code, repo, message) => ({
  ok: false,
  code,
  // Client-facing kind: `gated_repo` is the license-acceptance affordance every gated surface keys off; `hf_token_missing` is the paste-a-token one.
  kind: code === 'HF_GATED' ? 'gated_repo' : 'hf_token_missing',
  repo,
  message,
});

const probeTarget = async (target, { token, fetchImpl, timeoutMs }) => {
  if (!HF_REPO_ID_RE.test(target.repo)) return null;
  const file = target.only?.[0] || PROBE_FALLBACK_FILE;
  const url = buildHfResolveUrl(target.repo, target.revision, file);
  try {
    // `redirect: 'manual'` keeps the bearer token on huggingface.co: the 302 to the LFS CDN is never followed here.
    const res = await fetchImpl(url, {
      method: 'HEAD',
      redirect: 'manual',
      headers: buildHfAuthHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) {
      return blocked('HF_TOKEN_INVALID', target.repo,
        `Hugging Face rejected the saved token for ${target.repo} (expired or invalid). Create a new read token and save it below.`);
    }
    if (res.status === 403) {
      return blocked('HF_GATED', target.repo,
        `Hugging Face denied access to ${target.repo}. The token is valid but its license has not been accepted. Open ${hfPageUrl(target.repo)}, accept the terms, then download again.`);
    }
    return null;
  } catch {
    // Timeout or network failure: unknown, not gated. The download itself will report the real error.
    return null;
  }
};

/**
 * @param {{repo: string, revision?: string|null, only?: string[]}[]} targets The targets the download would fetch that are NOT already cached.
 * @param {{token?: string|null, fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 * @returns {Promise<{ok: true} | {ok: false, code: string, kind: string, repo: string, message: string}>}
 */
export async function preflightHfAccess(targets, { token = null, fetchImpl = fetch, timeoutMs = HF_ACCESS_TIMEOUT_MS } = {}) {
  if (targets.length === 0) return { ok: true };
  if (!token) {
    const repo = targets[0].repo;
    return blocked('HF_TOKEN_MISSING', repo,
      `${repo} needs a Hugging Face token. Accept its license at ${hfPageUrl(repo)}, create a read token, and save it below.`);
  }
  const verdicts = await Promise.all(targets.map((target) => probeTarget(target, { token, fetchImpl, timeoutMs })));
  const failure = verdicts.find(Boolean);
  return failure || { ok: true };
}

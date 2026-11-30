/**
 * Checks, before any bytes are fetched, that every gated Hugging Face repo a download would pull is reachable with the saved token (or, with no token, is not gated at all).
 *
 * Only a definite HTTP 401/403 blocks. A network error, timeout, 404 or 5xx is "unknown" and lets the download proceed, so the existing error handling still applies. The token is only ever sent to huggingface.co; redirects are not followed, so the CDN hop never receives it.
 *
 * External contract (verified against Lightricks/LTX-2.5, black-forest-labs/FLUX.1-dev and dgrauet/ltx-2.5-mlx-q8): on a gated repo the model card and README are public, so HEAD on README.md or LICENSE returns 200 with or without a token. `.gitattributes` and the weight files return 401 (GatedRepo) anonymously and 403 with a token that has not accepted the license. That is why the probe never targets a public file.
 */

import { buildHfAuthHeaders, buildHfResolveUrl, HF_REPO_ID_RE } from '../lib/huggingfaceLora.js';

const HF_ACCESS_TIMEOUT_MS = 8000;

// Every HF repo has `.gitattributes`, and it is gated along with the weights on a gated repo. A whole-repo target has no file list, so it probes this.
const PROBE_FALLBACK_FILE = '.gitattributes';

// Public on a gated repo (model card, license, notices), so a HEAD on one can never reveal a gate.
const PUBLIC_FILE_RE = /^(readme|license|licence|notice)(\.|$)|\.md$|^\.gitattributes$/i;

const hfPageUrl = (repo) => `https://huggingface.co/${repo}`;

// The file a target's probe HEADs: the first non-public file in its `only` list (so a leading README/LICENSE never masks a gated weight), else the fallback.
const probeFileFor = (only = []) => {
  const basename = (file) => file.split('/').pop();
  return only.find((file) => !PUBLIC_FILE_RE.test(basename(file))) || PROBE_FALLBACK_FILE;
};

// Maps a definite HTTP refusal to a block. Without a token every refusal means "no token", since an anonymous request can't prove a license; with a token, 401 is a bad token and 403 is an unaccepted license.
const refusalFor = (status, { token, repo }) => {
  if (!token) {
    return {
      code: 'HF_TOKEN_MISSING',
      kind: 'hf_token_missing',
      message: `${repo} needs a Hugging Face token. Accept its license at ${hfPageUrl(repo)}, create a read token, and save it below.`,
    };
  }
  if (status === 401) {
    return {
      code: 'HF_TOKEN_INVALID',
      kind: 'hf_token_missing',
      message: `Hugging Face rejected the saved token for ${repo} (expired or invalid). Create a new read token and save it below.`,
    };
  }
  return {
    code: 'HF_GATED',
    kind: 'gated_repo',
    message: `Hugging Face denied access to ${repo}. The token is valid but its license has not been accepted. Open ${hfPageUrl(repo)}, accept the terms, then download again.`,
  };
};

const probeTarget = async (target, { token, fetchImpl, timeoutMs }) => {
  if (!HF_REPO_ID_RE.test(target.repo)) return null;
  const url = buildHfResolveUrl(target.repo, target.revision, probeFileFor(target.only));
  try {
    // `redirect: 'manual'` keeps the bearer token on huggingface.co: the 302 to the LFS CDN is never followed here.
    const res = await fetchImpl(url, {
      method: 'HEAD',
      redirect: 'manual',
      headers: buildHfAuthHeaders(token),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 401 && res.status !== 403) return null;
    return { ok: false, ...refusalFor(res.status, { token, repo: target.repo }), repo: target.repo };
  } catch {
    // Timeout or network failure: unknown, not gated. The download itself will report the real error.
    return null;
  }
};

/**
 * @param {{repo: string, revision?: string|null, only?: string[]}[]} targets The targets the download would fetch that are NOT already cached.
 * @param {{token?: string|null, fetchImpl?: typeof fetch, timeoutMs?: number}} [options] With no token the probes are anonymous, so a gated target reports HF_TOKEN_MISSING and an open one passes.
 * @returns {Promise<{ok: true} | {ok: false, code: string, kind: string, repo: string, message: string}>} The first refusal in target order; the repo named is the one that refused.
 */
export async function preflightHfAccess(targets, { token = null, fetchImpl = fetch, timeoutMs = HF_ACCESS_TIMEOUT_MS } = {}) {
  const verdicts = await Promise.all(targets.map((target) => probeTarget(target, { token, fetchImpl, timeoutMs })));
  return verdicts.find(Boolean) || { ok: true };
}

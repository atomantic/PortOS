/**
 * Inline Hugging Face access steps for a Video Gen model download the server refused before fetching anything.
 *
 * The download stream reports a missing token (`hf_token_missing`) or an unaccepted license (`gated_repo`) as a terminal error with the repo. This renders the shared token form and the repo's license link, so the user can fix access in place. Any other error renders nothing; the caller keeps its own message for those.
 */

import HfTokenBanner from '../imageGen/HfTokenBanner';

const HF_ACCESS_ERROR_KINDS = new Set(['gated_repo', 'hf_token_missing']);

export const isHfAccessError = (error) => HF_ACCESS_ERROR_KINDS.has(error?.kind);

export default function VideoGenHfAccessNotice({ error }) {
  if (!isHfAccessError(error)) return null;
  const models = error.repo ? [{ label: error.repo, url: `https://huggingface.co/${error.repo}` }] : [];
  return (
    <div className="mt-2 space-y-2">
      <p role="status" className="text-[11px] text-port-error">{error.message}</p>
      <HfTokenBanner models={models} />
    </div>
  );
}

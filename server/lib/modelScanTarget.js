/**
 * Map a local-LLM install id or a Hugging Face ref to the repo, quant and record key a model scan is stored under.
 *
 * Ollama names Hugging Face models `hf.co/<repo>:<quant>` (and stores installed
 * ids lowercased); LM Studio names them `<repo>@<quant>` or a bare `<repo>`.
 * The key is lowercase because Hugging Face repo ids are case-insensitive and
 * both spellings must find the same record. The client mirrors `modelScanKey`
 * in `client/src/lib/modelScanKey.js`; keep the two identical.
 */

const REPO_RE = /^[A-Za-z0-9][\w.-]{0,95}\/[\w.-]{1,96}$/;

/** True for a well-formed `owner/name` Hugging Face repo id. */
export const isHfRepoId = (value) => typeof value === 'string' && REPO_RE.test(value) && !value.includes('..');

const normalizeQuant = (quant) => {
  const value = typeof quant === 'string' ? quant.trim() : '';
  return value && value.toLowerCase() !== 'latest' ? value : null;
};

/**
 * The stored record key for a scan target.
 *
 * @param {{ repo: string, quant?: string|null }} target
 */
export const modelScanKey = ({ repo, quant = null }) => {
  const q = normalizeQuant(quant);
  return `${String(repo).toLowerCase()}${q ? `:${q.toLowerCase()}` : ''}`;
};

/**
 * The Hugging Face target behind a local-LLM install id, or null when the id
 * names something that is not on Hugging Face (a bare Ollama registry model).
 *
 * @param {'ollama'|'lmstudio'|string} backend
 * @param {string} modelId
 * @returns {{ repo: string, quant: string|null }|null}
 */
export function scanTargetFromModelId(backend, modelId) {
  const raw = String(modelId || '').trim();
  const url = raw.match(/^https?:\/\/(?:www\.)?(?:huggingface\.co|hf\.co)\/([^/?#]+\/[^/?#@:]+)/i);
  if (url) return isHfRepoId(url[1]) ? { repo: url[1], quant: null } : null;
  if (backend === 'ollama') {
    const match = raw.match(/^(?:hf\.co|huggingface\.co)\/([^:]+)(?::(.+))?$/i);
    if (!match || !isHfRepoId(match[1])) return null;
    return { repo: match[1], quant: normalizeQuant(match[2]) };
  }
  if (backend === 'lmstudio') {
    const [repo, quant] = raw.split('@');
    return isHfRepoId(repo) ? { repo, quant: normalizeQuant(quant) } : null;
  }
  return null;
}

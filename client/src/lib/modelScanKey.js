// The Hugging Face repo and quant behind a local-LLM install id, and the key its security scan is stored under.
//
// Mirrors `server/lib/modelScanTarget.js` exactly: the server stores scans by
// `modelScanKey`, and the Models page looks a row's scan up by the same key.
// Keep the two identical.

const REPO_RE = /^[A-Za-z0-9][\w.-]{0,95}\/[\w.-]{1,96}$/;

const isHfRepoId = (value) => typeof value === 'string' && REPO_RE.test(value) && !value.includes('..');

const normalizeQuant = (quant) => {
  const value = typeof quant === 'string' ? quant.trim() : '';
  return value && value.toLowerCase() !== 'latest' ? value : null;
};

export const modelScanKey = ({ repo, quant = null }) => {
  const q = normalizeQuant(quant);
  return `${String(repo).toLowerCase()}${q ? `:${q.toLowerCase()}` : ''}`;
};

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

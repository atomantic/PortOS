import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { RefreshCw, AlertTriangle, Check, Database, X } from 'lucide-react';
import BrailleSpinner from '../BrailleSpinner';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import LoadFailedState from '../ui/LoadFailedState';
import { getSettings, updateSettings } from '../../services/apiSystem';
import { getLocalLlmStatus } from '../../services/apiLocalLlm';
import { getCatalogStats, backfillCatalogEmbeddings } from '../../services/apiCatalog';
import EmbeddingSourceNotice from './EmbeddingSourceNotice';

// Provider-agnostic embeddings configuration: the single store (#18296) behind
// the creative catalog's semantic search AND memory (Brain, Chief of Staff)
// retrieval; other surfaces only link here. Vector dim is pinned
// to 768 (matches the live `vector(768)` columns); the dropdown calls out
// known 768-dim models so the user picks one that won't get rejected.

const PROVIDERS = [
  { id: 'none', label: 'Disabled', description: "Don't embed catalog or memory records. Rows persist; semantic search falls back to text until you backfill." },
  { id: 'ollama', label: 'Ollama', description: 'Use a locally installed Ollama embedding model.' },
  { id: 'lmstudio', label: 'LM Studio', description: 'Use an LM Studio embedding model.' },
];

// 768-dim models we know about. Used as the recommendation hint in the
// dropdown — the user can still type any other model name.
const KNOWN_768_DIM = {
  ollama: ['nomic-embed-text', 'snowflake-arctic-embed:s'],
  lmstudio: ['nomic-ai/nomic-embed-text-v1.5-GGUF', 'text-embedding-nomic-embed-text-v1.5'],
};

// Rows per backfill request; the tab drains batches sequentially.
const BACKFILL_BATCH = 50;

const EMBEDDING_HINT_RE = /embed|bge|nomic|mxbai|gte|e5|arctic/i;

export default function EmbeddingsTab() {
  const [provider, setProvider] = useState('none');
  const [model, setModel] = useState('');
  const [saved, setSaved] = useState({ provider: 'none', model: '' });
  // settings.embeddings never saved: memory still runs on the legacy CoS
  // config, which the notice names, until the first save here.
  const [unsaved, setUnsaved] = useState(false);
  const [models, setModels] = useState({ ollama: [], lmstudio: [] });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  // Failed reads stay distinct from "disabled" settings and "no installed
  // models": the settings failure blocks the form (no Save over unseen values),
  // the model failure keeps the last list beside a retryable error.
  const [settingsFailed, setSettingsFailed] = useState(false);
  const [modelsError, setModelsError] = useState(null);
  // A reachable status endpoint still reports a backend whose model list failed
  // as `modelsError` beside an empty `models` array.
  const [backendListErrors, setBackendListErrors] = useState({});
  // Catalog coverage (`withEmbeddings` of `total`); null = unread or failed.
  const [stats, setStats] = useState(null);
  const [backfill, setBackfill] = useState(null); // { includeStale, embedded, failed } while running
  const cancelRef = useRef(false);
  const mountedRef = useRef(false);

  const refreshModels = async () => {
    setModelsLoading(true);
    const status = await getLocalLlmStatus({ silent: true }).catch((error) => {
      setModelsError(error instanceof Error ? error : new Error('Request failed'));
      return null;
    });
    if (status) {
      setModelsError(null);
      // A stopped backend (`available: false`) lists nothing without setting
      // `modelsError`; both are "couldn't list", not "none installed".
      const listErrors = {
        ollama: status.ollama?.modelsError || (status.ollama?.available === false ? 'Ollama is not running' : null),
        lmstudio: status.lmstudio?.modelsError || (status.lmstudio?.available === false ? 'LM Studio is not running' : null),
      };
      setBackendListErrors(listErrors);
      const listed = (backend) => (status[backend]?.models || []).map((m) => m.id || m.name).filter(Boolean);
      setModels((prev) => {
        const next = { ...prev };
        for (const backend of ['ollama', 'lmstudio']) {
          const fresh = listed(backend);
          // Keep the last list only when a failure came back empty; a partial
          // (fallback) list is still the newest answer.
          if (fresh.length > 0 || !listErrors[backend]) next[backend] = fresh;
        }
        return next;
      });
    }
    setModelsLoading(false);
  };

  const loadSettings = async () => {
    setLoading(true);
    const settings = await getSettings({ silent: true }).catch(() => null);
    setLoading(false);
    if (!settings) {
      setSettingsFailed(true);
      return;
    }
    setSettingsFailed(false);
    const cfg = settings.embeddings || {};
    setUnsaved(!cfg.provider);
    setProvider(cfg.provider || 'none');
    setModel(cfg.model || '');
    setSaved({ provider: cfg.provider || 'none', model: cfg.model || '' });
    refreshModels();
  };

  const refreshStats = async () => {
    const next = await getCatalogStats({ silent: true }).catch(() => null);
    if (mountedRef.current) setStats(next);
  };

  useEffect(() => {
    mountedRef.current = true;
    loadSettings();
    refreshStats();
    return () => {
      mountedRef.current = false;
      cancelRef.current = true;
    };
  }, []);

  const candidateModels = useMemo(() => {
    if (provider === 'none') return [];
    const installed = models[provider] || [];
    const filtered = installed.filter((id) => EMBEDDING_HINT_RE.test(id));
    const known = KNOWN_768_DIM[provider] || [];
    // Combine, dedupe, preserve order: filtered installed first, then known not-yet-installed.
    const seen = new Set();
    const out = [];
    for (const m of [...filtered, ...known]) {
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
    return out;
  }, [provider, models]);

  const modelsLoadError = modelsError
    || (backendListErrors[provider] ? new Error(String(backendListErrors[provider])) : null);

  const dirty = provider !== saved.provider || (model || '') !== (saved.model || '');

  const handleSave = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    await updateSettings({
      embeddings: { provider, model: model.trim() || null },
    }, { silent: true }).then(() => {
      setSaved({ provider, model: model.trim() || '' });
      setUnsaved(false);
      toast.success('Embeddings settings saved');
    }).catch((err) => {
      toast.error(`Save failed: ${err?.message || 'unknown error'}`);
    }).finally(() => setSaving(false));
  };

  const runBackfill = async (includeStale) => {
    if (backfill) return;
    cancelRef.current = false;
    let embedded = 0;
    let failed = 0;
    setBackfill({ includeStale, embedded, failed });
    let error = null;
    while (!cancelRef.current) {
      const batch = await backfillCatalogEmbeddings({ limit: BACKFILL_BATCH, includeStale }, { silent: true })
        .catch((err) => { error = err; return null; });
      if (!batch) break;
      embedded += batch.embedded;
      failed += batch.failed;
      if (!mountedRef.current) return;
      setBackfill({ includeStale, embedded, failed });
      // Failed rows come back in the next batch, so stop once a batch embeds
      // nothing (or the queue is short) rather than re-requesting forever.
      if (batch.processed < BACKFILL_BATCH || batch.embedded === 0) break;
    }
    if (!mountedRef.current) return;
    const cancelled = cancelRef.current;
    setBackfill(null);
    if (error) toast.error(`Backfill failed: ${error.message || 'unknown error'}`);
    else toast.success(`${cancelled ? 'Backfill cancelled' : 'Backfill finished'}: ${embedded} embedded${failed ? `, ${failed} failed` : ''}`);
    refreshStats();
  };

  if (loading) return <BrailleSpinner text="Loading embeddings settings" />;
  if (settingsFailed) {
    return (
      <LoadFailedState
        title="Could not load embeddings settings"
        hint="The saved provider and model are unknown, so they can't be edited until they load."
        onRetry={loadSettings}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-400">
        Vector embeddings power semantic search across the creative catalog (Characters, Ideas,
        Scenes, …) and the memory system (Brain, Chief of Staff retrieval). PortOS expects
        768-dimensional vectors; pick a 768-dim model below or your saves will be rejected.
        Switching models changes the vector space, so re-embed afterwards (Brain → Config →
        Reprocess for memory, the catalog backfill for ingredients).
      </p>
      {unsaved && <EmbeddingSourceNotice inPlace />}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      {/* Provider picker */}
      <div className="space-y-2">
        <label htmlFor="embeddings-provider" className="block text-sm font-medium text-gray-300">
          Provider
        </label>
        <select
          id="embeddings-provider"
          value={provider}
          onChange={(e) => {
            const next = e.target.value;
            setProvider(next);
            // Clear model when provider changes so we don't carry a foreign-provider name.
            if (next !== saved.provider) setModel('');
          }}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white"
        >
          {PROVIDERS.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>
        <p className="text-xs text-gray-500">
          {PROVIDERS.find((p) => p.id === provider)?.description}
        </p>
      </div>

      {/* Model picker — hidden when provider is 'none' */}
      {provider !== 'none' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label htmlFor="embeddings-model" className="block text-sm font-medium text-gray-300">
              Model
            </label>
            <button
              type="button"
              onClick={refreshModels}
              disabled={modelsLoading}
              className="flex items-center gap-1 text-xs text-gray-400 hover:text-gray-200 disabled:opacity-50"
            >
              <RefreshCw size={12} className={modelsLoading ? 'animate-spin' : ''} />
              Refresh
            </button>
          </div>
          <input
            id="embeddings-model"
            list="embeddings-model-options"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            placeholder="nomic-embed-text"
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white"
          />
          <datalist id="embeddings-model-options">
            {candidateModels.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          {modelsLoadError && (
            <ListLoadError what="installed models" error={modelsLoadError} onRetry={refreshModels} retrying={modelsLoading} />
          )}
          {candidateModels.length === 0 && !modelsLoading && !modelsLoadError && (
            <div className="flex items-start gap-2 text-xs text-amber-400">
              <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
              <span>
                No installed embedding models detected on {provider}. Install one in{' '}
                <Link to="/models/llms" className="underline hover:text-amber-300">LLMs</Link>
                {' '}(e.g. <code className="text-amber-300">nomic-embed-text</code> on Ollama).
              </span>
            </div>
          )}
          {(models[provider] || []).length > 0 && !EMBEDDING_HINT_RE.test(model) && model && (
            <div className="flex items-start gap-2 text-xs text-amber-400">
              <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
              <span>
                <code>{model}</code> doesn't look like an embedding model. Embeddings must be
                768-dim; non-embedding models will fail at ingest time.
              </span>
            </div>
          )}
        </div>
      )}
      </div>

      <div className="space-y-2 border-t border-port-border pt-4">
        <h3 className="text-sm font-medium text-gray-300">Catalog backfill</h3>
        <p className="text-xs text-gray-500" data-testid="embedding-coverage">
          {stats
            ? `${stats.withEmbeddings} of ${stats.total} catalog ingredients embedded`
            : 'Catalog embedding coverage unavailable'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => runBackfill(false)}
            disabled={provider === 'none' || saved.provider === 'none' || dirty || !!backfill}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-port-card border border-port-border hover:border-port-accent disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm rounded"
          >
            <Database size={14} />
            Embed missing
          </button>
          <button
            type="button"
            onClick={() => runBackfill(true)}
            disabled={provider === 'none' || saved.provider === 'none' || dirty || !!backfill}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-port-card border border-port-border hover:border-port-accent disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm rounded"
          >
            <RefreshCw size={14} />
            Re-embed stale / all
          </button>
          {backfill && (
            <button
              type="button"
              onClick={() => { cancelRef.current = true; }}
              className="flex items-center gap-1 px-3 py-1.5 text-sm text-gray-300 hover:text-white"
            >
              <X size={14} />
              Cancel
            </button>
          )}
        </div>
        {backfill && (
          <p className="text-xs text-gray-400" role="status">
            Embedding… {backfill.embedded} embedded{backfill.failed ? `, ${backfill.failed} failed` : ''}
          </p>
        )}
        {(provider === 'none' || dirty) && (
          <p className="text-xs text-gray-500">
            {dirty ? 'Save your changes before backfilling.' : 'Pick a provider and save to enable backfill.'}
          </p>
        )}
      </div>

      <div className="flex items-center gap-3 pt-2">
        <button
          type="button"
          onClick={handleSave}
          disabled={!dirty || saving}
          className="flex items-center gap-1.5 px-4 py-2 bg-port-accent hover:bg-port-accent/80 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium rounded transition-colors"
        >
          {saving ? 'Saving…' : (
            <>
              <Check size={14} />
              Save
            </>
          )}
        </button>
        {!dirty && !loading && (
          <span className="text-xs text-gray-500">
            Saved: {saved.provider === 'none' ? 'Disabled' : `${saved.provider}${saved.model ? ` · ${saved.model}` : ''}`}
          </span>
        )}
      </div>
    </div>
  );
}

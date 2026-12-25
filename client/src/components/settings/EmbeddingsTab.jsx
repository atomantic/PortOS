import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { getNavPageForPath } from '../../../../server/lib/navManifest.js';
import { RefreshCw, AlertTriangle, Check, Database, X } from '../icons';
import PageSkeleton from '../ui/PageSkeleton';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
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

const INITIAL_FORM = { provider: 'none', model: '', neverSaved: true };
// settings.embeddings never saved: memory still runs on the legacy CoS config, which the notice names,
// until the first save here. That flag is not an edit, so it never counts as a change.
const FORM_COMPARATORS = { neverSaved: () => true };
const readForm = (settings) => {
  const cfg = settings.embeddings || {};
  return { provider: cfg.provider || 'none', model: cfg.model || '', neverSaved: !cfg.provider };
};
const writeForm = ({ provider, model }) => ({ provider, model: model.trim() || null });
const normalizeForm = (values) => ({ ...values, model: values.model.trim(), neverSaved: false });

export default function EmbeddingsTab() {
  const { values, saved, isDirty: dirty, set, state, loadError, retry, save, saving, discard, guard } = useSettingsSlice({
    read: readForm,
    write: writeForm,
    slicePath: 'embeddings',
    normalize: normalizeForm,
    initial: INITIAL_FORM,
    comparators: FORM_COMPARATORS,
    successMessage: 'Embeddings settings saved',
    failureLabel: 'Save failed',
    guardUnsaved: true,
  });
  const { provider, model, neverSaved: unsaved } = values;
  const [models, setModels] = useState({ ollama: [], lmstudio: [] });
  // The first read has not settled. An empty list before it starts is not
  // "none installed"; the empty-model warning keys off this flag.
  const [modelsLoading, setModelsLoading] = useState(true);
  // Failed reads stay distinct from "disabled" settings and "no installed
  // models": the settings failure blocks the form (no Save over unseen values),
  // the model failure keeps the last list beside a retryable error.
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

  const refreshStats = async () => {
    const next = await getCatalogStats({ silent: true }).catch(() => null);
    if (mountedRef.current) setStats(next);
  };

  useEffect(() => {
    mountedRef.current = true;
    refreshStats();
    return () => {
      mountedRef.current = false;
      cancelRef.current = true;
    };
  }, []);

  // The installed-model list is only useful once the saved provider is known.
  const ready = state === 'ready';
  useEffect(() => { if (ready) refreshModels(); }, [ready]);

  // Installed matches only. Known 768-dim names stay in the datalist even when
  // nothing is installed, so the empty-model warning cannot key off that list.
  const installedEmbeddingModels = useMemo(() => {
    if (provider === 'none') return [];
    return (models[provider] || []).filter((id) => EMBEDDING_HINT_RE.test(id));
  }, [provider, models]);

  const candidateModels = useMemo(() => {
    if (provider === 'none') return [];
    const known = KNOWN_768_DIM[provider] || [];
    // Combine, dedupe, preserve order: filtered installed first, then known not-yet-installed.
    const seen = new Set();
    const out = [];
    for (const m of [...installedEmbeddingModels, ...known]) {
      if (!seen.has(m)) { seen.add(m); out.push(m); }
    }
    return out;
  }, [provider, installedEmbeddingModels]);

  const modelsLoadError = modelsError
    || (backendListErrors[provider] ? new Error(String(backendListErrors[provider])) : null);

  const handleSave = () => { if (dirty) save(); };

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

  if (state === 'loading') return <PageSkeleton header="none" label="Loading embeddings settings" layout="grid" gridColsClass="lg:grid-cols-2" cards={2} sidebar={false} />;
  if (state === 'load-failed') {
    return (
      <ListLoadError
        what="embeddings settings"
        error={loadError}
        onRetry={retry}
        className="max-w-xl"
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-sm text-port-text-muted">
        Vector embeddings power semantic search across the creative catalog (Characters, Ideas,
        Scenes, …) and the memory system (Brain, Chief of Staff retrieval). PortOS expects
        768-dimensional vectors; pick a 768-dim model below or your saves will be rejected.
        Switching models changes the vector space, so re-embed afterwards (Brain → Config →
        Reprocess for memory, the catalog backfill for ingredients).
      </p>
      {unsaved && <EmbeddingSourceNotice inPlace />}
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved embeddings settings?"
        label="Discard unsaved embeddings settings"
        onDiscard={() => { discard(); guard.proceed(); }}
      />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
      {/* Provider picker */}
      <div className="space-y-2">
        <label htmlFor="embeddings-provider" className="block text-sm font-medium text-port-text">
          Provider
        </label>
        <select
          id="embeddings-provider"
          value={provider}
          onChange={(e) => {
            const next = e.target.value;
            set('provider', next);
            // Clear model when provider changes so we don't carry a foreign-provider name.
            if (next !== saved.provider) set('model', '');
          }}
          className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text"
        >
          {PROVIDERS.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
        </select>
        <p className="text-xs text-port-text-muted">
          {PROVIDERS.find((p) => p.id === provider)?.description}
        </p>
      </div>

      {/* Model picker — hidden when provider is 'none' */}
      {provider !== 'none' && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label htmlFor="embeddings-model" className="block text-sm font-medium text-port-text">
              Model
            </label>
            <button
              type="button"
              onClick={refreshModels}
              disabled={modelsLoading}
              className="port-btn port-btn-secondary flex items-center gap-1 px-2 py-1 text-xs disabled:opacity-50"
            >
              <RefreshCw size={12} className={modelsLoading ? 'animate-spin' : ''} />
              Refresh
            </button>
          </div>
          <input
            id="embeddings-model"
            list="embeddings-model-options"
            value={model}
            onChange={(e) => set('model', e.target.value)}
            placeholder="nomic-embed-text"
            className="w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-port-text"
          />
          <datalist id="embeddings-model-options">
            {candidateModels.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
          {modelsLoadError && (
            <ListLoadError what="installed models" error={modelsLoadError} onRetry={refreshModels} retrying={modelsLoading} />
          )}
          {installedEmbeddingModels.length === 0 && !modelsLoading && !modelsLoadError && (
            <div className="flex items-start gap-2 text-xs text-port-warning">
              <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
              <span>
                No installed embedding models detected on {provider}. Install one in{' '}
                <Link to="/models/llms?source=recommended" className="underline hover:decoration-2">{getNavPageForPath('/models/llms')?.label || 'Model Library'}</Link>
                {' '}(e.g. <code className="text-port-warning">nomic-embed-text</code> on Ollama).
              </span>
            </div>
          )}
          {(models[provider] || []).length > 0 && !EMBEDDING_HINT_RE.test(model) && model && (
            <div className="flex items-start gap-2 text-xs text-port-warning">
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
        <h2 className="text-sm font-medium text-port-text">Catalog backfill</h2>
        <p className="text-xs text-port-text-muted" data-testid="embedding-coverage">
          {stats
            ? `${stats.withEmbeddings} of ${stats.total} catalog ingredients embedded`
            : 'Catalog embedding coverage unavailable'}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => runBackfill(false)}
            disabled={provider === 'none' || saved.provider === 'none' || dirty || !!backfill}
            className="port-btn port-btn-secondary flex items-center gap-1.5 px-3 py-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Database size={14} />
            Embed missing
          </button>
          <button
            type="button"
            onClick={() => runBackfill(true)}
            disabled={provider === 'none' || saved.provider === 'none' || dirty || !!backfill}
            className="port-btn port-btn-secondary flex items-center gap-1.5 px-3 py-1.5 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <RefreshCw size={14} />
            Re-embed stale / all
          </button>
          {backfill && (
            <button
              type="button"
              onClick={() => { cancelRef.current = true; }}
              className="port-btn port-btn-secondary flex items-center gap-1 px-3 py-1.5 text-sm"
            >
              <X size={14} />
              Cancel
            </button>
          )}
        </div>
        {backfill && (
          <p className="text-xs text-port-text-muted" role="status">
            Embedding… {backfill.embedded} embedded{backfill.failed ? `, ${backfill.failed} failed` : ''}
          </p>
        )}
        {(provider === 'none' || dirty) && (
          <p className="text-xs text-port-text-muted">
            {dirty ? 'Save your changes before backfilling.' : 'Pick a provider and save to enable backfill.'}
          </p>
        )}
      </div>

      <div className="flex items-center gap-3 pt-2">
        <button
          type="button"
          onClick={handleSave}
          disabled={!dirty || saving}
          className="port-btn port-btn-primary flex gap-1.5"
        >
          {saving ? 'Saving…' : (
            <>
              <Check size={14} />
              Save
            </>
          )}
        </button>
        {!dirty && (
          <span className="text-xs text-port-text-muted">
            Saved: {saved.provider === 'none' ? 'Disabled' : `${saved.provider}${saved.model ? ` · ${saved.model}` : ''}`}
          </span>
        )}
      </div>
    </div>
  );
}

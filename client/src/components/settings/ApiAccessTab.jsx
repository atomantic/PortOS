import { useState, useEffect, useCallback } from 'react';
import { Link } from '../../lib/router/index.js';
import { Bot, Globe, Lock, Unlock, Copy, RefreshCw, ExternalLink } from '../icons';
import BrailleSpinner from '../BrailleSpinner';
import PageSkeleton from '../ui/PageSkeleton';
import ListLoadError from '../ui/ListLoadError';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useSettingsSlice from '../../hooks/useSettingsSlice';
import { getApiCatalog, getOpenApiSpec } from '../../services/apiSystem';
import { copyToClipboard } from '../../lib/clipboard';
import { pluralize } from '../../lib/textUtils';

const DEFAULT_ACCESS = { exposed: false, requireAuth: false };
const DEFAULT_AGENT_CONTEXT = {
  enabled: false,
  profile: 'metadata',
  scopes: ['navigation', 'workspaces'],
  actions: { readPortos: false, writePortos: false, callToolRecipes: false, manageEidoverse: false, visitEidoversePeers: false, browserVaultFill: false },
};
const AGENT_CONTEXT_SCOPES = [
  { id: 'navigation', label: 'Navigation', hint: 'PortOS page labels, aliases, and paths.' },
  { id: 'workspaces', label: 'Workspaces', hint: 'App presence and task counts; never repository paths or branches.' },
  { id: 'brain', label: 'Brain', hint: 'Searchable Brain records; metadata-only unless summary mode is selected.' },
  { id: 'identity', label: 'Identity export', hint: 'Section presence only; never raw identity records or Privacy Vault data.' },
];

const exampleCurl = (card, baseUrl) => {
  const example = card.example || {};
  const lines = [`curl -X ${example.method || 'GET'} ${baseUrl}${example.path || card.publicBase}`];
  if (example.body) {
    lines.push("  -H 'content-type: application/json'");
    lines.push(`  -d '${JSON.stringify(example.body)}'`);
  }
  if (example.output) lines.push(`  --output ${example.output}`);
  return lines.join(' \\\n');
};

const Toggle = ({ id, checked, onChange, label, hint, disabled }) => (
  <div className="flex items-start gap-3">
    <input
      id={id}
      aria-label={label}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      className="w-4 h-4 mt-0.5 shrink-0 disabled:opacity-50"
    />
    <label htmlFor={id} className={`flex flex-col min-w-0 flex-1 ${disabled ? '' : 'cursor-pointer'}`}>
      <span className={`text-sm ${disabled ? 'text-port-text-muted' : 'text-port-text'}`}>{label}</span>
      {hint && <span className="text-xs text-gray-500">{hint}</span>}
    </label>
  </div>
);

const INITIAL_FORM = { access: {}, agentContext: DEFAULT_AGENT_CONTEXT };
const readForm = (settings) => ({
  access: settings?.apiAccess || {},
  agentContext: {
    ...DEFAULT_AGENT_CONTEXT,
    ...(settings?.agentContext || {}),
    scopes: settings?.agentContext?.scopes?.length ? settings.agentContext.scopes : DEFAULT_AGENT_CONTEXT.scopes,
    actions: { ...DEFAULT_AGENT_CONTEXT.actions, ...(settings?.agentContext?.actions || {}) },
  },
});

export function ApiAccessTab() {
  // Every control saves as it flips: it applies locally, saves its field, and reverts if the save fails.
  // `saving` (any scope in flight) disables every control, so saves are serialized.
  const { values, set, state, loadError, retry, save, saving, isSaving, discard, guard } = useSettingsSlice({
    read: readForm,
    initial: INITIAL_FORM,
    successMessage: null,
    failureLabel: 'Failed to save',
    guardUnsaved: true,
  });
  const { access, agentContext } = values;
  const [spec, setSpec] = useState(null);
  const [apiCards, setApiCards] = useState(null);
  const [apiCatalogError, setApiCatalogError] = useState('');
  const [announcement, setAnnouncement] = useState('');

  // window.location.origin is the tailnet host the user is browsing from, so
  // the example curls are copy-pasteable from this machine.
  const baseUrl = typeof window !== 'undefined' ? window.location.origin : '';

  const loadSpec = useCallback(async ({ announce = false } = {}) => {
    if (announce) setAnnouncement('');
    try {
      const nextSpec = await getOpenApiSpec({ silent: true });
      setSpec(nextSpec);
      if (announce) {
        const pathCount = Object.keys(nextSpec?.paths || {}).length;
        setAnnouncement(`OpenAPI spec refreshed (${pluralize(pathCount, 'path')}).`);
      }
    } catch {
      setSpec(null);
      if (announce) setAnnouncement('OpenAPI spec could not be refreshed.');
    }
  }, []);

  const loadApiCards = useCallback(() => {
    setApiCatalogError('');
    getApiCatalog({ silent: true })
      .then((catalog) => setApiCards(catalog.externallyExposableApis || []))
      .catch((error) => setApiCatalogError(error?.message || 'API catalog unavailable'));
  }, []);

  useEffect(() => {
    loadApiCards();
    loadSpec();
  }, [loadApiCards, loadSpec]);

  const entryFor = (id) => ({ ...DEFAULT_ACCESS, ...(access[id] || {}) });

  // Applies `next` to one field, saves `patch` for it, and puts the field back to the saved value if the
  // save fails.
  const commit = async (scope, field, next, patch, slicePath, description = 'API access setting') => {
    setAnnouncement('');
    set(field, next);
    const ok = await save({ scope, slicePath, fields: [field], patch, normalize: (submitted) => ({ ...submitted, [field]: next }) });
    if (!ok) discard([field]);
    else setAnnouncement(`${description} saved.`);
    return ok;
  };

  const patchAccess = async (id, partial, description) => {
    const entry = { ...entryFor(id), ...partial };
    // The slice PATCH merges this entry into the stored apiAccess map, so the other APIs' flags are
    // untouched; the entry itself is replaced as a value, so both of its flags ride.
    if (await commit(id, 'access', { ...access, [id]: entry }, { [id]: entry }, 'apiAccess', description)) loadSpec(); // exposed-set changed → refresh the documented paths
  };

  const patchAgentContext = (partial, description) => {
    const next = { ...agentContext, ...partial };
    // Only the changed setting is sent; the server resolves defaults when it reads the config.
    return commit('agent-context', 'agentContext', next, partial, 'agentContext', description);
  };

  const patchAgentContextScope = (scope, checked, label) => {
    const scopes = checked
      ? [...new Set([...agentContext.scopes, scope])]
      : agentContext.scopes.filter((candidate) => candidate !== scope);
    if (scopes.length > 0) patchAgentContext({ scopes }, `${label} scope ${checked ? 'enabled' : 'disabled'}`);
  };

  const patchAgentContextAction = (action, checked, label) => patchAgentContext({
    actions: { ...agentContext.actions, [action]: checked },
  }, `${label} ${checked ? 'enabled' : 'disabled'}`);

  if (state === 'loading') return <PageSkeleton header="none" label="Loading API access settings" cards={3} sidebar={false} />;
  // Both editors save complete settings slices. Defaults are safe only after
  // a successful read confirms the slices are absent, never after a failed read.
  if (state === 'load-failed') return <ListLoadError what="API access settings" error={loadError} onRetry={retry} />;

  return (
    <div className="space-y-6">
      <UnsavedChangesConfirm
        guard={guard}
        when={!saving}
        question="Discard your unsaved API access changes?"
        label="Discard unsaved API access changes"
        onDiscard={() => { discard(); guard.proceed(); }}
      />
      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-2">
        <div className="flex items-center gap-2 text-white">
          <Globe size={18} />
          <h2 className="text-lg font-semibold">API Access</h2>
        </div>
        <p className="text-xs text-gray-500">
          Expose individual PortOS services as HTTP APIs on your network. When you enable a
          PortOS password (Settings → Security), the whole app is gated by default — but an
          exposed API here can stay <strong>passwordless</strong> so other machines on your
          tailnet can call it. Toggle <em>Require auth</em> to gate a specific API behind the
          password while leaving the rest open. Only read/synthesis endpoints are public;
          config and control endpoints always require the password.
        </p>
        <Link to="/api-reference/catalog" className="inline-flex items-center gap-1 text-xs font-medium text-port-accent hover:underline pointer-coarse:min-h-11">
          Browse all APIs <ExternalLink size={11} />
        </Link>
      </div>

      {apiCatalogError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-port-error/40 bg-port-error/5 p-4 text-sm text-port-error">
          <span>API exposure controls are unavailable: {apiCatalogError}</span>
          <button type="button" onClick={loadApiCards} className="rounded border border-port-error/40 px-3 py-1.5 text-xs hover:bg-port-error/10">Retry</button>
        </div>
      )}
      {apiCards === null && !apiCatalogError && <BrailleSpinner text="Loading API catalog" />}

      {(apiCards || []).map((card) => {
        const settingsKey = card.settingsKey || card.id;
        const entry = entryFor(settingsKey);
        // Disable EVERY card's toggles while ANY save is in flight, not just
        // this card's. Each PUT sends a full apiAccess snapshot and the server
        // replaces the whole key, so two overlapping saves could let the older
        // one land last and clobber the newer toggle. Serializing to one save
        // at a time removes the race. `cardBusy` still drives this card's spinner.
        const cardBusy = isSaving(settingsKey);
        const busy = saving;
        return (
          <div key={card.id} className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-white">
                  <h3 className="text-base font-semibold">{card.label}</h3>
                  {entry.exposed ? (
                    entry.requireAuth
                      ? <span className="inline-flex items-center gap-1 text-xs text-port-warning"><Lock size={12} /> auth required</span>
                      : <span className="inline-flex items-center gap-1 text-xs text-port-success"><Unlock size={12} /> passwordless</span>
                  ) : (
                    <span className="text-xs text-gray-500">not exposed</span>
                  )}
                </div>
                <p className="text-xs text-gray-500 mt-1">{card.description}</p>
              </div>
              {cardBusy && <BrailleSpinner />}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Toggle
                id={`api-${card.id}-exposed`}
                checked={entry.exposed}
                disabled={busy}
                onChange={(v) => patchAccess(settingsKey, { exposed: v }, `${card.label} network exposure ${v ? 'enabled' : 'disabled'}`)}
                label="Expose on the network"
                hint="Off by default. Nothing is reachable until you turn this on."
              />
              <Toggle
                id={`api-${card.id}-auth`}
                checked={entry.requireAuth}
                disabled={busy || !entry.exposed}
                onChange={(v) => patchAccess(settingsKey, { requireAuth: v }, `${card.label} auth requirement ${v ? 'enabled' : 'disabled'}`)}
                label="Require auth (password)"
                hint="When off, this API is callable without the PortOS password."
              />
            </div>

            <div className="space-y-2">
              <div className="text-xs text-gray-400">Public base URL</div>
              <code className="block bg-port-bg border border-port-border rounded-lg px-3 py-2 text-xs text-port-accent break-all">
                {baseUrl}{card.publicBase}
              </code>
            </div>

            <details className="text-xs text-gray-500">
              <summary className="cursor-pointer select-none">Example request</summary>
              <div className="mt-2 relative">
                <pre className="bg-port-bg border border-port-border rounded-lg p-3 overflow-x-auto text-[11px] text-gray-300 whitespace-pre">
{exampleCurl(card, baseUrl)}
                </pre>
                <button
                  type="button"
                  onClick={() => copyToClipboard(exampleCurl(card, baseUrl), 'Example copied')}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute top-2 right-2 p-1.5 rounded bg-port-border hover:bg-port-border/70 text-white"
                  aria-label="Copy example request"
                  title="Copy example request"
                >
                  <Copy size={12} />
                </button>
              </div>
            </details>
          </div>
        );
      })}

      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-white">
              <Bot size={18} />
              <h3 className="text-base font-semibold">Agent Tools (MCP)</h3>
              <span className={`text-xs ${agentContext.enabled ? 'text-port-success' : 'text-gray-500'}`}>
                {agentContext.enabled ? 'local access enabled' : 'disabled'}
              </span>
            </div>
            <p className="text-xs text-gray-500 mt-1">
              A governed context and semantic-action surface for agents running on this machine.
              It accepts loopback connections only, never tailnet or public traffic, and makes no LLM
              calls by itself. Context and action grants are independently opt-in.
            </p>
          </div>
          {isSaving('agent-context') && <BrailleSpinner />}
        </div>

        <Toggle
          id="agent-context-enabled"
          checked={agentContext.enabled}
          disabled={saving}
          onChange={(enabled) => patchAgentContext({ enabled }, `Local MCP context ${enabled ? 'enabled' : 'disabled'}`)}
          label="Enable local MCP context"
          hint="Off by default. Enabling does not expose the endpoint beyond this machine."
        />

        <fieldset className="space-y-2" disabled={saving}>
          <legend className="text-xs font-medium text-gray-300 mb-2">Allowed context scopes</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {AGENT_CONTEXT_SCOPES.map((scope) => {
              const checked = agentContext.scopes.includes(scope.id);
              return (
                <Toggle
                  key={scope.id}
                  id={`agent-context-scope-${scope.id}`}
                  checked={checked}
                  disabled={saving || (checked && agentContext.scopes.length === 1)}
                  onChange={(value) => patchAgentContextScope(scope.id, value, scope.label)}
                  label={scope.label}
                  hint={scope.hint}
                />
              );
            })}
          </div>
        </fieldset>

        <fieldset className="space-y-2" disabled={saving}>
          <legend className="text-xs font-medium text-gray-300 mb-2">Semantic action grants</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Toggle
              id="agent-context-action-read"
              checked={agentContext.actions.readPortos}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('readPortos', value, 'Allow semantic PortOS reads')}
              label="Allow semantic PortOS reads"
              hint="Brain, goals, journal, calendar, health, feed, catalog, and runtime adapters."
            />
            <Toggle
              id="agent-context-action-write"
              checked={agentContext.actions.writePortos}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('writePortos', value, 'Allow semantic PortOS updates')}
              label="Allow semantic PortOS updates"
              hint="Typed Brain, journal, goals, health-log, and feed-state actions, and requests for your help with a browser tab; no raw routes or shell."
            />
            <Toggle
              id="agent-context-action-recipes"
              checked={agentContext.actions.callToolRecipes}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('callToolRecipes', value, 'Allow saved read recipes')}
              label="Allow saved read recipes"
              hint="Invoke eligible Persistent Mind recipes with these Agent Tools grants. Recipe authoring stays Mind-only."
            />
            <Toggle
              id="agent-context-action-eidoverse-travel"
              checked={agentContext.actions.visitEidoversePeers}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('visitEidoversePeers', value, 'Allow federated Eidoverse guest travel and chat')}
              label="Allow federated Eidoverse guest travel and chat"
              hint="Visit registered peers as a guest and exchange live chat. This explicitly allows cross-instance messaging."
            />
            <Toggle
              id="agent-context-action-eidoverse"
              checked={agentContext.actions.manageEidoverse}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('manageEidoverse', value, 'Allow private Eidoverse world management')}
              label="Allow private Eidoverse world management"
              hint="Project resources, build bounded content, manage world roles, and speak as the persistent Chief of Staff identity."
            />
            <Toggle
              id="agent-context-action-browser-vault-fill"
              checked={agentContext.actions.browserVaultFill}
              disabled={saving}
              onChange={(value) => patchAgentContextAction('browserVaultFill', value, 'Allow website login fill')}
              label="Allow website login fill"
              hint="List saved Privacy Center website logins and have PortOS type one into a managed-browser tab whose origin matches exactly. Agents never see the password, 2FA key or code."
            />
          </div>
          <p className="text-xs text-gray-500">
            All grants default off. MCP advertises only granted actions, with schemas generated from the same contracts used at runtime.
          </p>
        </fieldset>

        <div className="space-y-1">
          <label htmlFor="agent-context-profile" className="text-xs font-medium text-gray-300">Disclosure profile</label>
          <select
            id="agent-context-profile"
            value={agentContext.profile}
            disabled={saving}
            onChange={(event) => patchAgentContext({ profile: event.target.value }, `Disclosure profile set to ${event.target.value}`)}
            className="block w-full sm:max-w-md bg-port-bg border border-port-border rounded-lg px-3 py-2 text-sm text-white disabled:opacity-50"
          >
            <option value="metadata">Metadata only (recommended)</option>
            <option value="summary">Redacted summaries</option>
          </select>
          <p className="text-xs text-gray-500">
            Metadata mode searches redacted text (secrets and PII are stripped before matching) and returns only generic record labels and stable opaque references.
          </p>
        </div>

        <div className="space-y-1">
          <div className="text-xs text-gray-400">Local Streamable HTTP endpoint</div>
          <code className="block bg-port-bg border border-port-border rounded-lg px-3 py-2 text-xs text-port-accent break-all">
            /api/agent-context/mcp
          </code>
          <p className="text-xs text-gray-500">
            Runtime manifest: <code className="text-port-accent">/api/agent-context/manifest</code>
          </p>
        </div>
      </div>

      <div className="bg-port-card border border-port-border rounded-xl p-4 sm:p-6 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-base font-semibold text-white">OpenAPI spec</h3>
          <button
            type="button"
            onClick={() => loadSpec({ announce: true })}
            className="inline-flex items-center gap-2 px-3 py-1.5 bg-port-border hover:bg-port-border/70 text-white text-xs rounded-lg pointer-coarse:min-h-11"
          >
            <RefreshCw size={12} /> Refresh
          </button>
        </div>
        <p className="text-xs text-gray-500">
          Machine-readable description of every exposed API. Served at{' '}
          <code className="text-port-accent">/api/api-docs/openapi.json</code>.
        </p>
        <Link to="/api-reference/rest" className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline pointer-coarse:min-h-11">
          Open rendered reference <ExternalLink size={11} />
        </Link>
        {spec ? (
          <div className="text-xs text-gray-400">
            <span className="text-port-success">{pluralize(Object.keys(spec.paths || {}).length, 'path')}</span> documented
            {Object.keys(spec.paths || {}).length === 0 && ' — expose an API above to populate the spec.'}
          </div>
        ) : (
          <div className="text-xs text-gray-500">Spec unavailable.</div>
        )}
      </div>
      <p role="status" className="sr-only">{announcement}</p>
    </div>
  );
}

export default ApiAccessTab;

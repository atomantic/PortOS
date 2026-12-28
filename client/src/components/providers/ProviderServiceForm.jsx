import { useMemo, useState } from 'react';
import { ExternalLink } from '../icons';
import toast from '../ui/Toast';
import Drawer from '../Drawer';
import Banner from '../ui/Banner';
import ListLoadError from '../ui/ListLoadError';
import useListResource from '../../hooks/useListResource';
import { FormField } from '../ui/FormField';
import { INPUT_CLASS } from '../apps/constants';
import { getProviderServiceDefinitions, createProviderService } from '../../services/apiProviders.js';
import { DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL } from '../../../../server/lib/aiToolkit/internal/ollamaBacked.js';
import { SERVICE_SLUG_RE } from '../../../../server/lib/serviceDefinitions.js';
import { transportsFromDraft } from '../../lib/providerManagement';
import CustomEndpointTrustControl from './CustomEndpointTrustControl';

/**
 * "Add service" (#7567): definition → plan → credential / endpoint, in that
 * order, each step narrowing the next. A service INSTANCE is a definition the
 * user declared a plan for and gave a credential or an endpoint; nothing is
 * probed on create, and the catalog starts `unknown` until the card's explicit
 * Refresh — the same contract as `POST /api/providers/services`.
 *
 * Family decides which step applies:
 *   - `subscription` — auth lives in the harness; neither a key nor an endpoint.
 *   - `api-key` — an optional key for a bare OpenAI-compatible endpoint, or a
 *     required vendor key (stored here, read from the environment, or minted
 *     by a bootstrap wrapper at spawn) plus the transport's default endpoint.
 *   - `local` / `fleet` — an endpoint, required, because a daemon's port is
 *     decided per install and the definition declares none.
 */

const FAMILY_ORDER = ['local', 'subscription', 'api-key', 'fleet'];
const FAMILY_LABEL = {
  'api-key': 'Hosted APIs (key)',
  local: 'Local runtimes',
  subscription: 'Subscriptions (sign in through the harness)',
  fleet: 'Fleet hosts',
};
const PLAN_LABEL = { free: 'Free tier', paid: 'Paid / metered', subscription: 'Subscription', local: 'Local (no billing)' };
// The static `/ai/services/new` route would shadow a card addressed by this slug.
const RESERVED_SLUGS = new Set(['new']);

const EMPTY_DRAFT = Object.freeze({ definitionId: '', plan: '', label: '', slug: '', transports: {}, apiKey: '', credentialVia: 'stored', trustCustomEndpoint: false });

/** The transports a definition declares, as text the form edits, pre-filled from its defaults. */
const transportsDraftFor = (definition) => Object.fromEntries(
  Object.entries(definition?.transports || {}).map(([protocol, transport]) => [protocol, transport.defaultBaseUrl || '']),
);

const fetchDefinitions = () => getProviderServiceDefinitions({ silent: true })
  .then((data) => (Array.isArray(data?.definitions) ? data.definitions : []));

export default function ProviderServiceForm({ onClose, onCreated }) {
  const { items: definitions, state: definitionsState, error: definitionsError, retry: retryDefinitions } = useListResource(fetchDefinitions);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [busy, setBusy] = useState(false);
  const set = (key) => (e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }));

  const grouped = useMemo(() => FAMILY_ORDER
    .map((family) => ({ family, rows: definitions.filter((row) => row.family === family) }))
    .filter((group) => group.rows.length > 0), [definitions]);
  const definition = definitions.find((row) => row.id === draft.definitionId) || null;

  const pickDefinition = (definitionId) => {
    const next = definitions.find((row) => row.id === definitionId) || null;
    setDraft({
      ...EMPTY_DRAFT,
      definitionId,
      plan: next?.plans?.[0] || '',
      transports: transportsDraftFor(next),
    });
  };

  const supportsApiKey = definition?.family === 'api-key';
  const customEndpoint = definition?.id === 'openai-compatible';
  const hasCredentialSources = supportsApiKey && definition.envVars.length > 0;
  const declaredTransports = Object.entries(draft.transports);
  const endpointRequired = definition && definition.family !== 'subscription'
    && declaredTransports.length > 0 && declaredTransports.every(([, baseUrl]) => !baseUrl.trim());

  const submit = async (e) => {
    e.preventDefault();
    if (!definition) return;
    if (endpointRequired) {
      toast.error('This service declares no default endpoint — enter the one this install reaches it at');
      return;
    }
    if (RESERVED_SLUGS.has(draft.slug.trim())) {
      toast.error(`"${draft.slug.trim()}" is reserved by the page's own routes — pick another slug`);
      return;
    }
    const transports = transportsFromDraft(draft.transports);
    const body = {
      definitionId: definition.id,
      plan: draft.plan || undefined,
      ...(draft.label.trim() ? { label: draft.label.trim() } : {}),
      ...(draft.slug.trim() ? { slug: draft.slug.trim() } : {}),
      ...(Object.keys(transports).length > 0 ? { transports } : {}),
      ...(supportsApiKey ? { credentialVia: draft.credentialVia } : {}),
      ...(customEndpoint && draft.trustCustomEndpoint ? { trustCustomEndpoint: true } : {}),
      ...(supportsApiKey && draft.credentialVia === 'stored' && draft.apiKey.trim() ? { credentials: { apiKey: draft.apiKey.trim() } } : {}),
    };
    setBusy(true);
    const result = await createProviderService(body, { silent: true }).catch((err) => ({ error: err?.message || 'Could not add the service' }));
    setBusy(false);
    if (!result?.service) {
      toast.error(result?.error || 'Could not add the service');
      return;
    }
    toast.success(`${result.service.label} added — nothing was contacted; refresh its catalog when ready`);
    onCreated(result.service);
  };

  return (
    <Drawer open onClose={onClose} title="Add service" size="md" closeLabel="Close add service" closeOnBackdrop={false}>
      <form onSubmit={submit} className="space-y-4">
        {definitionsState === 'error' && (
          <ListLoadError what="the service definitions" error={definitionsError} onRetry={retryDefinitions} />
        )}
        {definitionsState === 'ready' && definitions.length === 0 && (
          <Banner tone="warning" size="sm">This server declares no service definitions to add.</Banner>
        )}
        <FormField label="Service *" hint="The backend a harness can be pointed at">
          <select
            id="service-definition"
            value={draft.definitionId}
            onChange={(e) => pickDefinition(e.target.value)}
            required
            className={INPUT_CLASS}
          >
            <option value="">{definitionsState === 'loading' ? 'Loading…' : 'Choose a service'}</option>
            {grouped.map((group) => (
              <optgroup key={group.family} label={FAMILY_LABEL[group.family]}>
                {group.rows.map((row) => <option key={row.id} value={row.id}>{row.label}</option>)}
              </optgroup>
            ))}
          </select>
        </FormField>

        {definition && (
          <>
            <FormField label="Plan *" hint="What you are entitled to on it — decides which models the catalog keeps and how cost is attributed">
              <select id="service-plan" value={draft.plan} onChange={set('plan')} className={INPUT_CLASS}>
                {definition.plans.map((plan) => <option key={plan} value={plan}>{PLAN_LABEL[plan] || plan}</option>)}
              </select>
            </FormField>

            {definition.family === 'subscription' && (
              <Banner tone="info" size="sm">
                Sign-in lives inside the {definition.harnessOnly || 'harness'} program. PortOS holds no key for it.
              </Banner>
            )}

            {supportsApiKey && (
              <fieldset className="space-y-2">
                <legend className="text-sm text-gray-400">Credential</legend>
                {hasCredentialSources && (
                  <div className="flex flex-wrap gap-3 text-sm text-gray-300">
                    {[['stored', 'Store a key here'], ['env', `Read ${definition.envVars[0]} from the environment`], ['bootstrap', 'A bootstrap wrapper supplies it at spawn']].map(([via, label]) => (
                      <label key={via} htmlFor={`service-via-${via}`} className="flex items-center gap-1.5 cursor-pointer">
                        <input
                          id={`service-via-${via}`}
                          type="radio"
                          name="service-credential-via"
                          value={via}
                          checked={draft.credentialVia === via}
                          onChange={() => setDraft((prev) => ({ ...prev, credentialVia: via }))}
                          className="accent-port-accent"
                        />
                        {label}
                      </label>
                    ))}
                  </div>
                )}
                {draft.credentialVia === 'stored' && (
                  <FormField label={hasCredentialSources ? 'API key' : 'API key (optional)'} compact>
                    <input
                      id="service-api-key"
                      type="password"
                      autoComplete="off"
                      value={draft.apiKey}
                      onChange={set('apiKey')}
                      className={INPUT_CLASS}
                      placeholder="Paste the key, or leave blank to add it later"
                    />
                  </FormField>
                )}
                {!hasCredentialSources && (
                  <p className="text-xs text-gray-500">
                    This endpoint may require a key. It is stored on this service and used for requests to its endpoint.
                  </p>
                )}
                {definition.keyUrl && (
                  <a href={definition.keyUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline">
                    Get a key <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>
                )}
              </fieldset>
            )}

            {declaredTransports.map(([protocol, baseUrl]) => {
              const defaultBaseUrl = definition.transports?.[protocol]?.defaultBaseUrl || null;
              const isRequired = !defaultBaseUrl;
              const hint = defaultBaseUrl
                ? 'The vendor default — change it only for a self-hosted gateway'
                : definition.family === 'local'
                  ? 'Where this install reaches the daemon'
                  : 'Enter the base URL for your custom gateway';
              const placeholder = definition.family === 'local'
                ? DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL
                : (defaultBaseUrl || 'https://api.example.com/v1');
              return (
                <FormField
                  key={protocol}
                  label={`${protocol} endpoint${isRequired ? ' *' : ''}`}
                  hint={hint}
                >
                  <input
                    id={`service-endpoint-${protocol}`}
                    type="url"
                    value={baseUrl}
                    required={isRequired}
                    onChange={(e) => { const value = e.target.value; setDraft((prev) => ({ ...prev, transports: { ...prev.transports, [protocol]: value }, trustCustomEndpoint: false })); }}
                    className={INPUT_CLASS}
                    placeholder={placeholder}
                  />
                </FormField>
              );
            })}

            {customEndpoint && (
              <div className="space-y-2">
                <CustomEndpointTrustControl
                  id="trust-custom-endpoint"
                  endpoint={draft.transports.openai}
                  checked={draft.trustCustomEndpoint}
                  onChange={(checked) => setDraft((prev) => ({ ...prev, trustCustomEndpoint: checked }))}
                  note="Only choose a host you trust."
                />
                {draft.plan === 'free' && (
                  <Banner tone="info" size="sm">Free is a declared plan, not a provider pricing guarantee. A trusted free connection stays on the selected provider instead of PortOS falling back to paid services. Confirm the model and spending limits with the gateway.</Banner>
                )}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="Label" hint={`Defaults to "${definition.label}"`} compact>
                <input id="service-label" type="text" value={draft.label} onChange={set('label')} className={INPUT_CLASS} />
              </FormField>
              <FormField label="Slug" hint={`The address a composite id names; defaults to "${definition.id}"`} compact>
                <input id="service-slug" type="text" value={draft.slug} pattern={SERVICE_SLUG_RE.source.slice(1, -1)} onChange={set('slug')} className={INPUT_CLASS} placeholder={definition.id} />
              </FormField>
            </div>
          </>
        )}

        <div className="flex flex-wrap gap-2 pt-2">
          <button type="submit" disabled={busy || !definition} className="port-btn port-btn-primary">
            {busy ? 'Adding…' : 'Add service'}
          </button>
          <button type="button" onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-port-border text-gray-300 hover:text-white">
            Cancel
          </button>
        </div>
      </form>
    </Drawer>
  );
}

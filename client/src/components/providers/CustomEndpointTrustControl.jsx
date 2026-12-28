import { describeCustomEndpointTrust } from '../../lib/providerManagement';

/**
 * Shared HTTPS origin trust checkbox for custom OpenAI-compatible endpoints.
 * Keeps `customOpenAiOrigin` (via `describeCustomEndpointTrust`) as the single
 * source of truth and links the disabled explanation via `aria-describedby`.
 */
export default function CustomEndpointTrustControl({ id, endpoint, checked, onChange, note }) {
  const { origin, canTrust, disabledReason } = describeCustomEndpointTrust(endpoint);
  const reasonId = disabledReason ? `${id}-reason` : undefined;

  return (
    <div className="space-y-1">
      <label
        htmlFor={id}
        className={`flex items-start gap-2 text-sm ${canTrust ? 'cursor-pointer text-port-text' : 'cursor-not-allowed text-port-text-muted'}`}
      >
        <input
          id={id}
          type="checkbox"
          checked={checked}
          disabled={!canTrust}
          aria-describedby={reasonId}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 accent-port-accent"
        />
        <span>
          Trust this HTTPS origin
          {origin ? <> (<code className="font-mono text-xs">{origin}</code>)</> : null}
          {" with this service's API key."}
          {note ? ` ${note}` : ''}
        </span>
      </label>
      {disabledReason && (
        <p id={reasonId} className="pl-6 text-xs text-port-text-muted">
          {disabledReason}
        </p>
      )}
    </div>
  );
}

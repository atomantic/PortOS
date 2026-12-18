// Shows PortOS network reachability and setup actions on the dashboard.

import { useState, useEffect, memo, useMemo } from 'react';
import { Link } from '../../../lib/router/index.js';
import {
  Shield,
  ShieldAlert,
  ShieldCheck,
  Globe,
  Lock,
  Unlock,
  Mic,
  MicOff,
  ExternalLink,
  AlertTriangle,
  CheckCircle
} from '../../icons';
import { getNetworkExposure } from '../../../services/apiSystem.js';
import { isLoopbackOrigin, describeMicAvailability } from '../../../lib/loopbackHost.js';
import NetworkSetupGuide from '../../NetworkSetupGuide.jsx';
import WidgetUnavailable from '../WidgetUnavailable.jsx';
import { GreebleRadar } from '../../greebles';

function CertModeBadge({ mode, host }) {
  if (mode === 'tailscale') {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm @xs:justify-end">
        <ShieldCheck size={14} className="text-port-success" />
        <span className="text-port-success">Trusted via Tailscale</span>
        {host && (
          <span className="text-gray-500 truncate" title={host}>· {host}</span>
        )}
      </div>
    );
  }
  if (mode === 'self-signed') {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm @xs:justify-end">
        <Shield size={14} className="text-port-warning" />
        <span className="text-port-warning">Self-signed cert</span>
      </div>
    );
  }
  if (mode === 'unknown') {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm @xs:justify-end">
        <Shield size={14} className="text-gray-400" />
        <span className="text-gray-400">HTTPS · cert metadata missing</span>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm @xs:justify-end">
      <ShieldAlert size={14} className="text-port-warning" />
      <span className="text-port-warning">No TLS — plain HTTP</span>
    </div>
  );
}

const NetworkExposureWidget = memo(function NetworkExposureWidget() {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    getNetworkExposure({ silent: true })
      .then((data) => {
        if (!cancelled) setStatus(data);
      })
      .catch(() => {
        if (!cancelled) setStatus(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [attempt]);

  const mic = useMemo(() => describeMicAvailability(), []);

  if (loading) return null;
  if (!status) return (
    <div className="bg-port-card border border-port-border rounded-xl p-4">
      <h2 className="mb-2 text-sm font-semibold text-white">Network Exposure</h2>
      <WidgetUnavailable onRetry={() => {
        setLoading(true);
        setAttempt(n => n + 1);
      }} />
    </div>
  );


  const { scheme, httpsEnabled, bind, loopbackMirror, cert, docsUrl } = status;
  const SchemeIcon = httpsEnabled ? Lock : Unlock;
  const schemeColor = httpsEnabled ? 'text-port-success' : 'text-port-warning';

  // "Surface area" warning — server bound on all interfaces with no TLS means
  // any device on the LAN/Tailnet can speak plain HTTP to it. PortOS expects
  // to live behind Tailscale, so we flag this rather than silently allow it.
  const exposedOverInsecureWan =
    !httpsEnabled && bind?.audience === 'all-interfaces';

  const postureBlips = [
    { angle: -Math.PI * 0.72, distance: 0.45, tone: httpsEnabled ? 'success' : 'warning' },
    { angle: -Math.PI * 0.18, distance: 0.64, tone: exposedOverInsecureWan ? 'error' : bind?.audience === 'loopback-only' ? 'success' : 'accent' },
    { angle: Math.PI * 0.32, distance: 0.54, tone: loopbackMirror?.enabled ? 'accent' : 'muted' },
    { angle: Math.PI * 0.82, distance: 0.74, tone: mic.available ? 'success' : 'warning' },
  ];
  const radarTone = exposedOverInsecureWan ? 'error' : httpsEnabled ? 'success' : 'warning';

  return (
    <div className="@container min-w-0 bg-port-card border border-port-border rounded-xl p-4">
      <div className="flex items-center justify-between gap-2 mb-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className={`p-2 rounded-lg ${httpsEnabled ? 'bg-port-success/10' : 'bg-port-warning/10'}`}>
            <Globe className={`w-5 h-5 ${schemeColor}`} />
          </div>
          <div className="min-w-0">
            <h2 className="text-base @sm:text-lg font-semibold leading-tight text-white">Network Exposure</h2>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
              <SchemeIcon size={14} className={schemeColor} />
              <span className={schemeColor}>{scheme.toUpperCase()}</span>
              <span className="text-gray-500">·</span>
              <span className="text-gray-400 font-mono text-xs">
                {bind.host}:{bind.port}
              </span>
            </div>
          </div>
        </div>
        <div className="hidden @xs:block shrink-0">
          <GreebleRadar
            blips={postureBlips}
            tone={radarTone}
            sweeping={!exposedOverInsecureWan}
            width={52}
            height={52}
            className="rounded-lg"
            title={`Network posture — ${scheme.toUpperCase()}, ${bind.audience}, mic ${mic.available ? 'ready' : 'blocked'}`}
            decorative
          />
        </div>
      </div>

      {exposedOverInsecureWan && (
        <div className="mb-4 flex items-start gap-2 px-3 py-2 rounded-lg bg-port-warning/10 text-port-warning text-sm">
          <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
          <span>
            Bound on all interfaces over plain HTTP — anyone on this LAN/Tailnet
            can reach PortOS unencrypted. Complete the secure-access step below to enable trusted HTTPS.
          </span>
        </div>
      )}

      {!status.setup?.complete && (
        <div className="mb-4">
          <NetworkSetupGuide networkExposure={status} compact />
        </div>
      )}

      <dl className="space-y-3 text-sm">
        <div className="flex flex-col gap-0.5 @xs:flex-row @xs:items-start @xs:justify-between @xs:gap-3">
          <dt className="shrink-0 text-gray-500 flex items-center gap-2">
            <Shield size={14} />
            Cert mode
          </dt>
          <dd className="min-w-0 max-w-full [overflow-wrap:anywhere] text-left @xs:text-right">
            <CertModeBadge mode={cert.mode} host={cert.tailscaleHost} />
          </dd>
        </div>

        <div className="flex flex-col gap-0.5 @xs:flex-row @xs:items-start @xs:justify-between @xs:gap-3">
          <dt className="shrink-0 text-gray-500 flex items-center gap-2">
            <Globe size={14} />
            Bind audience
          </dt>
          <dd className="min-w-0 text-left text-gray-300 @xs:text-right">
            {bind.audience === 'loopback-only' && 'Loopback only'}
            {bind.audience === 'all-interfaces' && 'All interfaces'}
            {bind.audience === 'specific-interface' && (
              <span className="font-mono text-xs">{bind.host}</span>
            )}
          </dd>
        </div>

        {loopbackMirror.enabled && (
          <div className="flex flex-col gap-0.5 @xs:flex-row @xs:items-start @xs:justify-between @xs:gap-3">
            <dt className="shrink-0 text-gray-500 flex items-center gap-2">
              <Unlock size={14} />
              Loopback HTTP mirror
            </dt>
            <dd className="min-w-0 text-left text-gray-300 @xs:text-right">
              {/* Mirror is bound to 127.0.0.1 server-side, so it's only
                  reachable when the browser is on the same host. Anywhere
                  else (Tailscale IP, LAN), an `http://localhost:5553` link
                  would resolve to the viewer's own machine and 404 — show
                  informational text instead of a broken link. */}
              {isLoopbackOrigin() ? (
                // Explicit 127.0.0.1, not `localhost`, because the mirror
                // listener binds to 127.0.0.1 specifically — an IPv6-
                // preferring resolver might map `localhost` to `::1` first
                // and the link would fail with ECONNREFUSED.
                <a
                  href={`http://127.0.0.1:${loopbackMirror.port}`}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-xs text-port-accent hover:underline"
                >
                  :{loopbackMirror.port}
                </a>
              ) : (
                <span className="font-mono text-xs text-gray-500" title="Reachable only from the PortOS host machine">
                  :{loopbackMirror.port} (host-only)
                </span>
              )}
            </dd>
          </div>
        )}

        <div className="flex flex-col gap-0.5 @xs:flex-row @xs:items-start @xs:justify-between @xs:gap-3">
          <dt className="shrink-0 text-gray-500 flex items-center gap-2">
            {mic.available ? <Mic size={14} /> : <MicOff size={14} />}
            Voice / mic
          </dt>
          <dd className="min-w-0 max-w-full [overflow-wrap:anywhere] text-left @xs:text-right">
            {mic.available ? (
              <div className="flex flex-wrap items-center gap-1 text-port-success @xs:justify-end">
                <CheckCircle size={14} />
                <span>Available</span>
                <span className="text-gray-500 text-xs">
                  ({mic.reason === 'https' ? 'HTTPS' : 'loopback'})
                </span>
              </div>
            ) : (
              <div className="flex items-start gap-1 text-port-warning @xs:justify-end">
                <AlertTriangle size={14} />
                <span>Blocked — HTTP on non-loopback origin</span>
              </div>
            )}
          </dd>
        </div>
      </dl>

      <div className="mt-4 pt-3 border-t border-port-border">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Link
            to="/capabilities"
            className="inline-flex min-h-[44px] items-center text-sm text-port-accent hover:text-port-accent/80 pointer-fine:@sm:min-h-0"
          >
            Open setup
          </Link>
          <a
            href={docsUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-[44px] items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 pointer-fine:@sm:min-h-0"
          >
            <span>Port + scheme guide</span>
            <ExternalLink size={12} />
          </a>
        </div>
      </div>
    </div>
  );
});

export default NetworkExposureWidget;

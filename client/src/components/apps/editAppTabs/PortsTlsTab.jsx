import { useState } from 'react';
import { Copy, Lock } from '../../icons';
import { upgradeAppTls } from '../../../services/apiApps.js';
import { PORTOS_APP_ID } from '../../../services/apiCore';
import { copyToClipboard } from '../../../lib/clipboard';
import toast from '../../ui/Toast';

export default function PortsTlsTab({ app, formData, setFormData, onTlsUpgraded }) {
  const [tlsUpgrading, setTlsUpgrading] = useState(false);
  const [tlsResult, setTlsResult] = useState(null);
  const [tlsError, setTlsError] = useState(null);
  const tlsNeedsForce = tlsError?.code === 'ALREADY_EXISTS';

  const handleUpgradeTls = async (force = false) => {
    const port = formData.tlsPort ? parseInt(formData.tlsPort, 10)
      : (formData.uiPort ? parseInt(formData.uiPort, 10) + 1000 : null);
    if (!port) {
      toast.error('Set a TLS Port first (or a UI Port to derive one)');
      return;
    }
    setTlsUpgrading(true);
    setTlsError(null);
    try {
      const result = await upgradeAppTls(app.id, { tlsPort: port, force });
      setTlsResult(result);
      setFormData(prev => ({ ...prev, tlsPort: String(port) }));
      onTlsUpgraded?.(port);
      toast.success(result.overwrote
        ? `Overwrote lib/tailscale-https.js in ${app.name}`
        : `Copied lib/tailscale-https.js into ${app.name}`);
    } catch (err) {
      setTlsError(err);
      if (err?.code === 'ALREADY_EXISTS') {
        toast.error('lib/tailscale-https.js already exists — use "Overwrite existing" to replace');
      } else {
        toast.error(err?.message || 'Upgrade failed');
      }
    } finally {
      setTlsUpgrading(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div>
          <label htmlFor="edit-app-ui-port" className="block text-sm text-gray-400 mb-1">UI Port</label>
          <input
            id="edit-app-ui-port"
            type="number"
            value={formData.uiPort}
            onChange={e => setFormData({ ...formData, uiPort: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
            placeholder="3000"
          />
        </div>
        <div>
          <label htmlFor="edit-app-dev-ui-port" className="block text-sm text-gray-400 mb-1">Dev UI Port</label>
          <input
            id="edit-app-dev-ui-port"
            type="number"
            value={formData.devUiPort}
            onChange={e => setFormData({ ...formData, devUiPort: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
            placeholder="3001"
          />
        </div>
        <div>
          <label htmlFor="edit-app-api-port" className="block text-sm text-gray-400 mb-1">API Port</label>
          <input
            id="edit-app-api-port"
            type="number"
            value={formData.apiPort}
            onChange={e => setFormData({ ...formData, apiPort: e.target.value })}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
            placeholder="3002"
          />
        </div>
      </div>
      <p className="text-xs text-gray-500">
        {formData.lifecycleEnabled ? 'These are launch destinations only. Change the listening port in the app’s own settings.' : <>Saving a changed port rewrites the matching value in this app's <code className="text-gray-400">ecosystem.config.cjs</code> (the source of truth PM2 reads). Restart the app for the new port to take effect.</>}
      </p>

      {app.id !== PORTOS_APP_ID && (
        <div className="bg-port-bg/50 border border-port-border rounded-lg p-3 space-y-2">
          <div className="flex items-center gap-2 flex-wrap">
            <Lock size={14} className="text-port-accent" />
            <label htmlFor="edit-app-tls-port" className="text-sm text-gray-300">TLS Port (HTTPS)</label>
            {!formData.lifecycleEnabled && <>
            <button
              type="button"
              onClick={() => handleUpgradeTls(false)}
              disabled={tlsUpgrading}
              className="port-studio-btn port-btn-tint ml-auto text-xs px-2 py-1 rounded disabled:opacity-50"
            >
              {tlsUpgrading ? 'Copying helper…' : 'Upgrade to TLS'}
            </button>
            {tlsNeedsForce && (
              <button
                type="button"
                onClick={() => handleUpgradeTls(true)}
                disabled={tlsUpgrading}
                className="text-xs px-2 py-1 bg-port-warning/20 text-port-warning hover:bg-port-warning/30 rounded disabled:opacity-50"
              >
                Overwrite existing
              </button>
            )}
            </>}
          </div>
          <div className="flex gap-2 items-center">
            <input
              id="edit-app-tls-port"
              type="number"
              value={formData.tlsPort}
              onChange={e => {
                setFormData({ ...formData, tlsPort: e.target.value });
                setTlsResult(null);  // snippet bakes port at upgrade time; stale once user edits
              }}
              className="w-32 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
              placeholder={formData.uiPort ? String(parseInt(formData.uiPort, 10) + 1000) : '4001'}
            />
            <span className="text-xs text-gray-500">
              Defaults to uiPort + 1000. Leave blank to disable HTTPS launch.
            </span>
          </div>
          {tlsResult && (
            <div className="bg-port-bg border border-port-border rounded p-2 text-xs">
              <div className="text-gray-400 mb-1">
                Copied helper to <code className="text-port-accent">{tlsResult.helperPath}</code>.
                Wire it up in your server entry:
              </div>
              <div className="relative">
                <pre className="always-dark bg-black/40 text-gray-200 p-2 rounded overflow-x-auto font-mono text-[11px] leading-tight">{tlsResult.snippet}</pre>
                <button
                  type="button"
                  onClick={() => copyToClipboard(tlsResult.snippet, 'Snippet copied')}
                  className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center absolute top-1 right-1 p-1 bg-port-border/60 hover:bg-port-border rounded"
                  aria-label="Copy snippet"
                >
                  <Copy size={12} />
                </button>
              </div>
              <div className="text-gray-500 mt-2">
                Point <code>CERT_DIR</code> at <code>{tlsResult.certDirHint}</code> (or symlink it) to share the Tailscale cert across apps.
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

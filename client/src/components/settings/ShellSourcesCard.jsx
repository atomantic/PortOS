import { useEffect, useState } from 'react';
import { Terminal } from '../icons';
import toast from '../ui/Toast';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';

// Install-wide opt-in read by server/services/layeredIntelligence/sources.js:
// off restricts unattended custom `cmd` sources to the read-only allowlist.
// Writes are host-control gated server-side (403 HOST_CONTROL_FORBIDDEN).
export default function ShellSourcesCard() {
  // null = not loaded / failed to load (never collapse into "off")
  const [trusted, setTrusted] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    getSettings({ silent: true })
      .then((settings) => { if (!cancelled) setTrusted(settings?.layeredIntelligence?.trustShellSources === true); })
      .catch(() => { if (!cancelled) setLoadFailed(true); });
    return () => { cancelled = true; };
  }, []);

  const toggle = async () => {
    const next = !trusted;
    setSaving(true);
    setError(null);
    const result = await patchSettingsSlice('layeredIntelligence', { trustShellSources: next }, { silent: true }).catch((err) => err);
    setSaving(false);
    if (result instanceof Error) {
      setError(result.message || 'Could not update the setting');
      return;
    }
    setTrusted(next);
    toast.success(next ? 'Full-shell custom commands enabled' : 'Custom commands restricted to read-only');
  };

  if (loadFailed) return <p className="text-sm text-port-error">Could not load the Layered Intelligence shell commands setting.</p>;
  if (trusted === null) return null;

  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-3">
      <h3 className="text-md font-semibold text-white flex items-center gap-2">
        <Terminal className="w-4 h-4" /> Layered Intelligence shell commands {trusted ? 'on' : 'off'}
      </h3>
      <p className="text-sm text-gray-400">
        Off (default): unattended custom <code>cmd</code> sources may only run read-only inspection commands, without pipes, redirects or other shell operators.
        On: they run as full shell commands with host privileges, for every app on this install. Changing this requires host control.
      </p>
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
      <button
        type="button"
        onClick={toggle}
        disabled={saving}
        className="min-h-11 px-3 py-2 rounded text-sm bg-port-border text-white disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {trusted ? 'Restrict to read-only commands' : 'Allow full-shell commands'}
      </button>
    </div>
  );
}

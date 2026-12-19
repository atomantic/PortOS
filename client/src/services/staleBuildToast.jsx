/**
 * Sticky toast shown when server's build id differs from client's.
 */

import toast from '../components/ui/Toast';

/**
 * Sticky toast shown when the server's build id no longer matches the build
 * id the current tab was served with. Manual reload — we don't auto-refresh
 * because the user might be mid-typing in a form.
 */
export function showStaleBuildToast() {
  toast(
    <div className="flex items-center gap-3">
      <span>New build available.</span>
      <button
        type="button"
        onClick={() => window.location.reload()}
        className="port-studio-btn port-studio-btn-primary"
      >
        Reload
      </button>
    </div>,
    { id: 'portos-stale-build', duration: Infinity, label: 'New build available' },
  );
}

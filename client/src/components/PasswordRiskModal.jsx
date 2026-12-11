// Confirms password-free operation with error, accepted, onAcceptedChange, and onAcknowledge.

import { Link } from '../lib/router/index.js';
import Modal from './ui/Modal.jsx';

export default function PasswordRiskModal({ error, accepted, onAcceptedChange, onAcknowledge }) {
  return (
    <Modal open highPriority closeOnEsc={false} closeOnBackdrop={false} usePortal ariaLabelledBy="password-risk-title"
      panelClassName="port-opaque-surface bg-port-card border border-port-warning rounded-lg p-5 space-y-4">
      <h2 id="password-risk-title" className="text-xl font-semibold text-port-warning">
        Protect this PortOS host with a password
      </h2>
      <p>PortOS can run commands and read or change files on this computer. Without a password, any device that can reach its APIs may gain that access, including a compromised machine on your LAN or Tailscale network.</p>
      <p>Set a strong, unique PortOS password to reduce this risk. Keep PortOS on your private network: a password does not make public internet exposure through Cloudflare tunnels, gateways, or port forwarding safe.</p>
      <p>Risk acceptance applies only to this browser. Other browsers will ask separately.</p>
      {error && <p role="alert" className="text-port-error">{error}</p>}
      <label htmlFor="password-risk-accept" className="flex items-start gap-3">
        <input id="password-risk-accept" type="checkbox" checked={accepted}
          onChange={(event) => onAcceptedChange(event.target.checked)} className="mt-1" />
        <span>I understand and accept the risk of other reachable devices accessing this host without a PortOS password.</span>
      </label>
      <div className="flex flex-col sm:flex-row gap-3">
        <Link to="/settings/security" className="min-h-11 px-4 py-2 bg-port-accent text-white rounded text-center">Set a PortOS password</Link>
        <button type="button" disabled={!accepted} onClick={onAcknowledge}
          className="min-h-11 px-4 py-2 border border-port-border rounded disabled:opacity-50">
          Accept risk and dismiss
        </button>
      </div>
    </Modal>
  );
}

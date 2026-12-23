/**
 * SyncBadge — presentational-only sync status icon for cards.
 *
 * Renders nothing when every configured peer is in parity. Every other state is
 * an icon-only button whose tooltip and accessible name carry the status label.
 *
 * Props:
 *   status   — 'in-parity' | 'diverged' | 'assets-missing' |
 *              'metadata-missing' | 'local-only' | 'peer-only' |
 *              'peer-unreachable' | 'peer-too-old' | 'fetch-failed' |
 *              'not-syncing' | 'unknown' | null | undefined
 *   configuredPeerCount — number of peers configured for the category
 *   reportedPeerCount   — number of peers that reported on this record
 *   onClick  — called when the badge button is clicked (e.g. open detail drawer)
 */

import { CheckCircle2, AlertTriangle, WifiOff, HelpCircle } from '../icons';

const STATUS_CONFIG = {
  'in-parity': {
    label: 'In sync',
    className: 'bg-port-success/15 text-port-success hover:bg-port-success/25',
    Icon: CheckCircle2,
  },
  diverged: {
    label: 'Diverged',
    className: 'bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    Icon: AlertTriangle,
  },
  'assets-missing': {
    label: 'Asset differences',
    className: 'bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    Icon: AlertTriangle,
  },
  'metadata-missing': {
    label: 'Metadata missing',
    className: 'bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    Icon: AlertTriangle,
  },
  'local-only': {
    label: 'Local only',
    className: 'bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    Icon: AlertTriangle,
  },
  'peer-only': {
    label: 'On peer only',
    className: 'bg-port-warning/15 text-port-warning hover:bg-port-warning/25',
    Icon: AlertTriangle,
  },
  'not-syncing': {
    label: 'Not syncing',
    className: 'bg-gray-600/20 text-gray-400 hover:bg-gray-600/30',
    Icon: WifiOff,
  },
  unknown: {
    label: 'Sync unknown',
    className: 'bg-gray-600/20 text-gray-400 hover:bg-gray-600/30',
    Icon: HelpCircle,
  },
  'peer-unreachable': {
    label: 'Peer offline',
    className: 'bg-gray-600/20 text-gray-400 hover:bg-gray-600/30',
    Icon: WifiOff,
  },
  'peer-too-old': {
    label: 'Peer update needed',
    className: 'bg-gray-600/20 text-gray-400 hover:bg-gray-600/30',
    Icon: HelpCircle,
  },
  'fetch-failed': {
    label: 'Sync check failed',
    className: 'bg-gray-600/20 text-gray-400 hover:bg-gray-600/30',
    Icon: HelpCircle,
  },
};

export default function SyncBadge({ status, onClick, configuredPeerCount, reportedPeerCount }) {
  if (!status) return null;

  const config = Object.hasOwn(STATUS_CONFIG, status) ? STATUS_CONFIG[status] : STATUS_CONFIG.unknown;

  const { className, Icon } = config;
  const partialParity = status === 'in-parity' && reportedPeerCount < configuredPeerCount;
  // Fully in parity is the only quiet state; a partial parity still shows, since some peers did not report.
  if (status === 'in-parity' && !partialParity) return null;
  const label = partialParity
    ? `In sync with ${reportedPeerCount} of ${configuredPeerCount} peers`
    : config.label;

  // Icon-only: the label is the tooltip and accessible name. 44px hit area on coarse pointers.
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`inline-flex items-center justify-center p-1 rounded pointer-coarse:min-h-11 pointer-coarse:min-w-11 transition-colors ${className}`}
    >
      <Icon className="w-3 h-3 flex-shrink-0" aria-hidden="true" />
    </button>
  );
}

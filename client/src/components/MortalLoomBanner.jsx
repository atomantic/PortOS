// Introduces the Mortal Loom connection for the named section.

import { useState } from 'react';
import { Link } from '../lib/router/index.js';
import { X, ExternalLink, Smartphone } from './icons';
import useSwapFocus from '../hooks/useSwapFocus.js';
import { safeReadStorage, safeWriteStorage } from '../lib/safeStorage';

const APP_STORE_URL = 'https://apps.apple.com/app/id6760883701';
const DISMISS_KEY = 'mortalloom-banner-dismissed-v1';

export default function MortalLoomBanner({ section = 'this data' }) {
  const [dismissed, setDismissed] = useState(() => (safeReadStorage(DISMISS_KEY) === '1' ? 'before' : null));
  const placeRef = useSwapFocus(dismissed);

  const handleDismiss = () => {
    safeWriteStorage(DISMISS_KEY, '1');
    setDismissed('now');
  };

  if (dismissed === 'before') return null;
  if (dismissed) return <div ref={placeRef} role="group" aria-label="Notice dismissed" />;

  return (
    <div className="mx-4 sm:mx-6 mt-3 mb-1 rounded-xl border border-port-accent/30 bg-gradient-to-r from-port-accent/10 to-port-accent/5 px-4 py-3 flex items-start gap-3">
      <div className="shrink-0 w-8 h-8 rounded-lg bg-port-accent/20 flex items-center justify-center">
        <Smartphone size={16} className="text-port-accent" />
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm text-white font-medium">
          {section} is now available in the MortalLoom app
        </p>
        <p className="text-xs text-gray-400 mt-0.5">
          Manage your longevity data natively on iPhone, iPad, and Mac — synced privately via iCloud.
        </p>
        <div className="flex flex-wrap items-center gap-3 mt-2">
          <a
            href={APP_STORE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="port-studio-btn port-studio-btn-primary gap-1 pointer-coarse:min-h-11"
          >
            Install on App Store
            <ExternalLink size={10} />
          </a>
          <Link
            to="/settings/mortalloom"
            className="inline-flex items-center pointer-coarse:min-h-11 text-xs text-gray-400 hover:text-white transition-colors"
          >
            Configure iCloud sync →
          </Link>
        </div>
      </div>
      <button
        onClick={handleDismiss}
        className="shrink-0 -mt-3 -mr-3 min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-lg text-gray-500 hover:text-white transition-colors"
        aria-label="Dismiss MortalLoom notice"
      >
        <X size={16} />
      </button>
    </div>
  );
}

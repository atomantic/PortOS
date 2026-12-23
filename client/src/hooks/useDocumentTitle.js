// Keeps the browser title in sync with the active navigation page and instance.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLocation } from '../lib/router/index.js';
import { getSelfInstance } from '../services/apiAppShell.js';
import { readShellBootstrap } from '../services/shellBootstrap.js';
import { getNavPageForPath } from '../lib/navShell.js';
import { getRecordTitles, subscribeRecordTitles } from '../lib/recordTitles.js';

const INSTANCE_NAME_EVENT = 'portos:instance-name-updated';

const STANDALONE_ROUTE_TITLES = {
  '/login': 'Sign in',
  '/fableloom/join': 'FableLoom Join',
  '/eidoverse/guest': 'Eidoverse Guest Visit',
};

const HTML_PAGE_LAUNCH_ROUTE = /^\/html-pages\/gallery\/[^/]+\/[^/]+\/launch$/i;

function normalizePathname(pathname) {
  const bare = String(pathname || '').split(/[?#]/)[0];
  if (!bare || bare === '/') return '/';
  return bare.replace(/\/+$/, '');
}

function getRoutePageTitle(pathname) {
  const normalized = normalizePathname(pathname);
  if (normalized === '/') return '';
  const standalone = STANDALONE_ROUTE_TITLES[normalized.toLowerCase()];
  if (standalone) return standalone;
  if (HTML_PAGE_LAUNCH_ROUTE.test(normalized)) return 'HTML Page';
  return getNavPageForPath(normalized)?.breadcrumb ?? 'Page not found';
}

export function setDocumentTitleInstanceName(name) {
  window.dispatchEvent(new CustomEvent(INSTANCE_NAME_EVENT, { detail: { name } }));
}

export default function useDocumentTitle(options = {}) {
  const { enabled = true, includeInstanceName = enabled } = typeof options === 'boolean'
    ? { enabled: options, includeInstanceName: options }
    : options;
  const { pathname } = useLocation();
  const [instanceName, setInstanceName] = useState('');

  useEffect(() => {
    if (!includeInstanceName) return undefined;
    let active = true;
    let nameUpdated = false;
    const onInstanceNameUpdated = (event) => {
      const name = event.detail?.name?.trim();
      if (name) {
        nameUpdated = true;
        setInstanceName(name);
      }
    };
    window.addEventListener(INSTANCE_NAME_EVENT, onInstanceNameUpdated);
    readShellBootstrap('selfInstance', () => getSelfInstance({ silent: true })).then((self) => {
      const name = self?.name?.trim();
      if (active && !nameUpdated && name) setInstanceName(name);
    }).catch(() => null);
    return () => {
      active = false;
      window.removeEventListener(INSTANCE_NAME_EVENT, onInstanceNameUpdated);
    };
  }, [includeInstanceName]);

  const page = getRoutePageTitle(pathname);
  const record = useSyncExternalStore(subscribeRecordTitles, getRecordTitles)[pathname];
  const visibleInstanceName = includeInstanceName ? instanceName : '';
  const title = `${record ? `${record} · ` : ''}${page ? `${page} · ` : ''}PortOS${visibleInstanceName ? `: ${visibleInstanceName}` : ''}`;
  useEffect(() => {
    if (enabled) document.title = title;
  }, [enabled, title]);
  return title;
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GitBranch,
  Camera,
  Users,
  Briefcase,
  Bird,
  Play,
  Music,
  MessageCircle,
  Cloud,
  Globe,
  AtSign,
  Link,
  Newspaper,
  PenTool,
  Plus,
  Trash2,
  ExternalLink,
  RefreshCw,
  Edit3,
  Check,
  X,
  Building2,
} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import { FormField } from '../../ui/FormField';
import {
  getSocialAccounts,
  getSocialAccountPlatforms,
  getSocialAccountStats,
  updateSocialAccount,
  createSocialAccount,
  deleteSocialAccount,
} from '../../../services/apiDigitalTwin.js';
import { getSocialAccountOrgLinks, createPrivacyOrg } from '../../../services/apiPrivacy.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import { focusGroup } from '../../../lib/a11yKeyboard.js';
import { isSafeHref } from '../../../lib/isSafeHref.js';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import useListResource from '../../../hooks/useListResource';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useDraftExit from '../../../hooks/useDraftExit.js';
import { useSocketEvent } from '../../../hooks/useSocketEvent';

// Platform icon mapping
const PLATFORM_ICONS = {
  github: GitBranch,
  instagram: Camera,
  facebook: Users,
  linkedin: Briefcase,
  x: Bird,
  youtube: Play,
  tiktok: Music,
  reddit: MessageCircle,
  bluesky: Cloud,
  mastodon: Globe,
  threads: AtSign,
  substack: Newspaper,
  medium: PenTool,
  other: Link
};

// Platform color mapping
const PLATFORM_COLORS = {
  github: 'text-gray-300 bg-gray-500/20 border-gray-500/30',
  instagram: 'text-pink-400 bg-pink-500/20 border-pink-500/30',
  facebook: 'text-blue-400 bg-blue-500/20 border-blue-500/30',
  linkedin: 'text-sky-400 bg-sky-500/20 border-sky-500/30',
  x: 'text-gray-300 bg-gray-500/20 border-gray-500/30',
  youtube: 'text-red-400 bg-red-500/20 border-red-500/30',
  tiktok: 'text-cyan-400 bg-cyan-500/20 border-cyan-500/30',
  reddit: 'text-orange-400 bg-orange-500/20 border-orange-500/30',
  bluesky: 'text-blue-300 bg-blue-400/20 border-blue-400/30',
  mastodon: 'text-purple-400 bg-purple-500/20 border-purple-500/30',
  threads: 'text-gray-300 bg-gray-500/20 border-gray-500/30',
  substack: 'text-orange-300 bg-orange-400/20 border-orange-400/30',
  medium: 'text-green-400 bg-green-500/20 border-green-500/30',
  other: 'text-gray-400 bg-gray-500/20 border-gray-500/30'
};

// Category labels
const CATEGORY_LABELS = {
  developer: 'Developer',
  social: 'Social',
  professional: 'Professional',
  writing: 'Writing',
  video: 'Video',
  community: 'Community',
  other: 'Other'
};

const CATEGORY_COLORS = {
  developer: 'text-green-400',
  social: 'text-pink-400',
  professional: 'text-sky-400',
  writing: 'text-orange-400',
  video: 'text-red-400',
  community: 'text-purple-400',
  other: 'text-gray-400'
};

// Empty form template
const EMPTY_FORM = {
  platform: '',
  username: '',
  displayName: '',
  url: '',
  bio: '',
  notes: ''
};

const fetchAccounts = () => getSocialAccounts({}, { silent: true }).then((data) => data?.accounts ?? []);
const fetchPlatforms = () => getSocialAccountPlatforms({ silent: true }).then((data) => data?.platforms ?? []);
const fetchOrgLinks = () => getSocialAccountOrgLinks({ silent: true });
// A peer sync merges social accounts; the server announces it with this event.
const SYNC_EVENT = 'digital-twin:changed';

export default function AccountsTab() {
  const accountsResource = useListResource(fetchAccounts, { retainOnRetry: true });
  const platformsResource = useListResource(fetchPlatforms, { retainOnRetry: true });
  const orgLinksResource = useListResource(fetchOrgLinks, { retainOnRetry: true });
  const { items: accounts, setItems: setAccounts, retry: retryAccounts } = accountsResource;
  const { items: platforms, retry: retryPlatforms } = platformsResource;
  const { items: orgLinkRows, setItems: setOrgLinkRows, retry: retryOrgLinks } = orgLinksResource;
  const [stats, setStats] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  // The form as it was opened.
  const [formOriginal, setFormOriginal] = useState(EMPTY_FORM);
  const draft = useDraftExit(showForm && !saving && JSON.stringify(form) !== JSON.stringify(formOriginal));
  const [deleting, setDeleting] = useState(null);
  // Map socialAccountId → { orgId, orgName } for the "in org registry" badge (#2147).
  const orgLinks = useMemo(() => Object.fromEntries(orgLinkRows.map(l => [l.socialAccountId, l])), [orgLinkRows]);
  // Without the link list an account that IS in the registry would offer "Add to
  // org registry" and create a duplicate org, so the action waits for a good read.
  // During a later read it stays in place, disabled.
  const orgLinksReady = orgLinksResource.state === 'ready';
  const orgLinksRead = useRef(false);
  if (orgLinksReady) orgLinksRead.current = true;
  const [linkingId, setLinkingId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  // The account whose Edit opened the form, null for Add Account: closing the form returns there.
  const [openerId, setOpenerId] = useState(null);
  const openerRef = useSwapFocus(showForm);
  const listRef = useSwapFocus(`${deleting} ${accounts.length}`);
  const [lastLinkedId, setLastLinkedId] = useState(null);
  const linkedRef = useSwapFocus(lastLinkedId);
  const platformRef = useRef(null);
  const openedByKey = useRef(false);
  const loaded = useRef(false);

  // The form opens above the pressed button, maybe off screen.
  useEffect(() => {
    if (!showForm) return;
    if (openedByKey.current) focusGroup(platformRef.current);
    platformRef.current.scrollIntoView({ block: 'nearest' });
  }, [showForm, openerId]);

  const loadStats = useCallback(async () => {
    const next = await getSocialAccountStats({ silent: true }).catch(() => null);
    // A failed background re-read keeps the totals already on screen.
    if (next) setStats(next);
  }, []);

  useEffect(() => {
    loadStats();
  }, [loadStats]);

  // The platform catalog is static; accounts, their org links and the stats are what a sync changes.
  const handleSynced = useCallback(() => {
    retryAccounts();
    retryOrgLinks();
    loadStats();
  }, [retryAccounts, retryOrgLinks, loadStats]);
  useSocketEvent(SYNC_EVENT, handleSynced, { reconcile: handleSynced });

  // Refresh was pressed and its lists are still on the way.
  const refreshing = useRef(false);
  const resources = [accountsResource, platformsResource, orgLinksResource];
  const reading = resources.some(({ state }) => state === 'loading');
  useEffect(() => {
    if (reading || !refreshing.current) return;
    refreshing.current = false;
    if (resources.every(({ state }) => state === 'ready')) toast.success('Social accounts refreshed');
  }, [reading]);
  const refresh = () => {
    refreshing.current = true;
    reloadAll();
  };

  const reloadAll = () => {
    retryAccounts();
    retryPlatforms();
    retryOrgLinks();
    loadStats();
  };

  // "Add to org registry": create a platform-category org linked to this account.
  const handleAddToOrgRegistry = async (account) => {
    setLinkingId(account.id);
    const created = await createPrivacyOrg({
      name: account.displayName || account.username,
      category: 'platform',
      website: account.url || '',
      socialAccountId: account.id,
      notes: `Linked from Digital Twin social account: ${account.platform}/${account.username}`
    }).catch(() => null);
    if (created) {
      // Reactive update — no full refetch.
      setOrgLinkRows(prev => [...prev, { socialAccountId: account.id, orgId: created.id, orgName: created.name }]);
      setLastLinkedId(account.id);
      toast.success(`Added ${created.name} to org registry`);
    }
    setLinkingId(null);
  };

  const handleSubmit = async () => {
    if (!form.platform || !form.username) {
      toast.error('Platform and username are required');
      return;
    }

    setSaving(true);

    let ok = false;
    if (editingId) {
      const updated = await updateSocialAccount(editingId, form).catch(() => null);
      if (updated) {
        ok = true;
        toast.success(`Updated ${form.platform} account`);
        setEditingId(null);
        setAccounts(prev => prev.map(a => (a.id === updated.id ? updated : a)));
      }
    } else {
      const created = await createSocialAccount(form).catch(() => null);
      if (created) {
        ok = true;
        toast.success(`Added ${form.platform} account`);
        setAccounts(prev => [...prev, created]);
      }
    }

    setSaving(false);
    // A failed save keeps the form open so the user's draft survives a retry.
    if (!ok) return;
    setShowForm(false);
    setForm(EMPTY_FORM);
    loadStats();
  };

  const openForm = (event, account = null) => draft.leave(() => {
    openedByKey.current = event.detail === 0;
    const opened = account ? {
      platform: account.platform,
      username: account.username,
      displayName: account.displayName || '',
      url: account.url || '',
      bio: account.bio || '',
      notes: account.notes || ''
    } : EMPTY_FORM;
    setForm(opened);
    setFormOriginal(opened);
    setEditingId(account?.id ?? null);
    setOpenerId(account?.id ?? null);
    setShowForm(true);
  });

  const handleDelete = async (id) => {
    setDeleting(id);
    const success = await deleteSocialAccount(id).catch(() => false);
    if (success !== false) {
      toast.success('Account removed');
      setAccounts(prev => prev.filter(a => a.id !== id));
      loadStats();
    }
    setDeleting(null);
  };

  const handleCancel = () => {
    setShowForm(false);
    setEditingId(null);
    setForm(EMPTY_FORM);
  };

  const selectedPlatformDef = platforms.find(p => p.id === form.platform);

  // Group accounts by category
  const groupedAccounts = {};
  for (const account of accounts) {
    const platformDef = platforms.find(p => p.id === account.platform);
    const category = platformDef?.category || 'other';
    if (!groupedAccounts[category]) groupedAccounts[category] = [];
    groupedAccounts[category].push(account);
  }

  // Only the first read takes the page: a later one keeps the rows, or the empty list, and an open form.
  if (accountsResource.state === 'ready' && platformsResource.state === 'ready') loaded.current = true;
  const loadError = !loaded.current && [accountsResource, platformsResource].find((resource) => resource.state === 'error' && resource.items.length === 0);
  if (loadError) {
    return (
      <div className="p-4">
        <ListLoadError what={loadError === accountsResource ? 'social accounts' : 'social platforms'} error={loadError.error} onRetry={reloadAll} />
      </div>
    );
  }

  if (!loaded.current && ((accountsResource.state === 'loading' && accounts.length === 0) || (platformsResource.state === 'loading' && platforms.length === 0))) {
    return <StackedCardsSkeleton label="Loading social accounts" cards={3} className="p-4" />;
  }

  return (
    <div className="space-y-6 p-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold text-white">Social Accounts</h2>
          <p className="text-sm text-gray-500">
            Your online presence directory and profile reference
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={refresh}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-gray-400 hover:text-white border border-port-border rounded-lg hover:bg-port-card transition-colors min-h-[40px] min-w-[40px] flex items-center justify-center"
            title="Refresh" aria-label="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${reading ? 'animate-spin' : ''}`} />
          </button>
          <button
            ref={openerId === null ? openerRef : undefined}
            onClick={openForm}
            className="port-btn port-btn-primary flex gap-2 min-h-[40px]"
          >
            <Plus className="w-4 h-4" />
            <span className="text-sm">Add Account</span>
          </button>
        </div>
      </div>

      {accountsResource.state === 'error' && (
        <ListLoadError what="social accounts" error={accountsResource.error} onRetry={retryAccounts} />
      )}
      {platformsResource.state === 'error' && (
        <ListLoadError what="social platforms" error={platformsResource.error} onRetry={retryPlatforms} />
      )}
      {orgLinksResource.state === 'error' && (
        <ListLoadError what="org registry links" error={orgLinksResource.error} onRetry={retryOrgLinks} />
      )}

      {/* Stats Summary */}
      {stats && stats.total > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <div className="text-2xl font-bold text-white">{stats.total}</div>
            <div className="text-xs text-gray-500">Total Accounts</div>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <div className="text-2xl font-bold text-port-accent-2">{Object.keys(stats.byCategory || {}).length}</div>
            <div className="text-xs text-gray-500">Categories</div>
          </div>
          <div className="bg-port-card border border-port-border rounded-lg p-3">
            <div className="text-2xl font-bold text-port-success">{Object.keys(stats.byPlatform || {}).length}</div>
            <div className="text-xs text-gray-500">Platforms</div>
          </div>
        </div>
      )}

      {/* Add/Edit Form */}
      {showForm && (
        <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-medium text-white">
              {editingId ? 'Edit Account' : 'Add Social Account'}
            </h3>
            <button
              onClick={handleCancel}
              aria-label="Close"
              className="p-1 text-gray-400 hover:text-white transition-colors min-h-[44px] min-w-[44px] flex items-center justify-center"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Platform selector */}
          <div>
            <span id="account-platform-label" className="block text-xs text-gray-500 mb-1">Platform</span>
            <div ref={platformRef} role="group" aria-labelledby="account-platform-label" className="grid grid-cols-4 sm:grid-cols-7 gap-2">
              {platforms.filter(p => p.id !== 'other').map(platform => {
                const Icon = PLATFORM_ICONS[platform.id] || Link;
                const isSelected = form.platform === platform.id;
                return (
                  <button
                    key={platform.id}
                    onClick={() => setForm(prev => ({ ...prev, platform: platform.id }))}
                    aria-pressed={isSelected}
                    className={`flex flex-col items-center gap-1 p-2 rounded-lg border transition-colors min-h-[40px] ${
                      isSelected
                        ? `${PLATFORM_COLORS[platform.id]} border-current`
                        : 'border-port-border text-gray-500 hover:text-gray-300 hover:border-gray-600'
                    }`}
                    title={platform.label}
                  >
                    <Icon className="w-4 h-4" />
                    <span className="text-[10px] leading-tight">{platform.label}</span>
                  </button>
                );
              })}
              {/* Other option */}
              <button
                onClick={() => setForm(prev => ({ ...prev, platform: 'other' }))}
                aria-pressed={form.platform === 'other'}
                className={`flex flex-col items-center gap-1 p-2 rounded-lg border transition-colors min-h-[40px] ${
                  form.platform === 'other'
                    ? 'border-gray-400 text-gray-300 bg-gray-500/20'
                    : 'border-port-border text-gray-500 hover:text-gray-300 hover:border-gray-600'
                }`}
                title="Other"
              >
                <Link className="w-4 h-4" />
                <span className="text-[10px] leading-tight">Other</span>
              </button>
            </div>
          </div>

          {/* Username and Display Name */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <FormField label="Username / Handle *" labelClassName="block text-xs text-gray-500 mb-1">
              <input
                type="text"
                value={form.username}
                onChange={e => setForm(prev => ({ ...prev, username: e.target.value }))}
                placeholder={selectedPlatformDef ? `Your ${selectedPlatformDef.label} username` : 'username'}
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent min-h-[40px]"
              />
            </FormField>
            <FormField label="Display Name" labelClassName="block text-xs text-gray-500 mb-1">
              <input
                type="text"
                value={form.displayName}
                onChange={e => setForm(prev => ({ ...prev, displayName: e.target.value }))}
                placeholder="Optional display name"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent min-h-[40px]"
              />
            </FormField>
          </div>

          {/* URL */}
          <FormField label="Profile URL" labelClassName="block text-xs text-gray-500 mb-1">
            <input
              type="url"
              value={form.url}
              onChange={e => setForm(prev => ({ ...prev, url: e.target.value }))}
              placeholder={(selectedPlatformDef?.urlTemplate !== '{url}'
                && selectedPlatformDef?.urlTemplate?.replace('{username}', form.username || 'username')) || 'https://...'}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent min-h-[40px]"
            />
          </FormField>

          {/* Bio */}
          <FormField label="Bio / Description" labelClassName="block text-xs text-gray-500 mb-1">
            <textarea
              value={form.bio}
              onChange={e => setForm(prev => ({ ...prev, bio: e.target.value }))}
              placeholder="What you use this account for, your profile bio, etc."
              rows={2}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent resize-y"
            />
          </FormField>

          {/* Notes */}
          <FormField label="Notes" labelClassName="block text-xs text-gray-500 mb-1">
            <textarea
              value={form.notes}
              onChange={e => setForm(prev => ({ ...prev, notes: e.target.value }))}
              placeholder="Private notes about this account"
              rows={2}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:outline-hidden focus:border-port-accent resize-y"
            />
          </FormField>


          {/* Actions */}
          <div className="flex items-center gap-2 pt-2 border-t border-port-border">
            <button
              onClick={handleSubmit}
              disabled={saving || !form.platform || !form.username}
              className="port-btn port-btn-primary flex gap-2"
            >
              {saving ? (
                <BrailleSpinner />
              ) : (
                <Check className="w-4 h-4" />
              )}
              <span className="text-sm">{editingId ? 'Update' : 'Add Account'}</span>
            </button>
            <button
              onClick={handleCancel}
              className="px-3 py-1.5 text-gray-400 hover:text-white border border-port-border rounded-lg hover:bg-port-card transition-colors text-sm"
            >
              Cancel
            </button>
          </div>
          <UnsavedChangesConfirm guard={draft.exit} question="Discard what you typed about this account?" label="Discard the account form" onDiscard={draft.discard} variant="box" />
        </div>
      )}

      <div ref={listRef} role="group" aria-label="Social accounts" className="space-y-6 empty:hidden">
      {/* Empty state */}
      {accounts.length === 0 && !showForm && (
        <div className="bg-port-card border border-port-border rounded-lg p-8 text-center">
          <Globe className="w-12 h-12 text-gray-600 mx-auto mb-3" />
          <h3 className="text-white font-medium mb-1">No social accounts yet</h3>
          <p className="text-sm text-gray-500 mb-4">
            Add your social media accounts to build your digital identity profile
            and reference your profiles across platforms.
          </p>
          <button
            onClick={openForm}
            className="port-btn port-btn-primary gap-2"
          >
            <Plus className="w-4 h-4" />
            Add Your First Account
          </button>
        </div>
      )}

      {/* Accounts grouped by category */}
      {Object.entries(groupedAccounts).sort(([a], [b]) => a.localeCompare(b)).map(([category, categoryAccounts]) => (
        <div key={category}>
          <h3 className={`text-sm font-medium mb-2 ${CATEGORY_COLORS[category] || 'text-gray-400'}`}>
            {CATEGORY_LABELS[category] || category}
          </h3>
          <div className="space-y-2">
            {categoryAccounts.map(account => {
              const Icon = PLATFORM_ICONS[account.platform] || Link;
              const accountName = `${platforms.find(p => p.id === account.platform)?.label ?? account.platform} @${account.username}`;
              const colorClass = PLATFORM_COLORS[account.platform] || PLATFORM_COLORS.other;
              return (
                <div
                  key={account.id}
                  className="bg-port-card border border-port-border rounded-lg p-3 group hover:border-gray-600 transition-colors"
                >
                  <div className="flex items-start gap-3">
                  {/* Platform icon */}
                  <div className={`shrink-0 w-10 h-10 rounded-lg border flex items-center justify-center ${colorClass}`}>
                    <Icon className="w-5 h-5" />
                  </div>

                  {/* Account info */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-white font-medium text-sm truncate">
                        {account.displayName || account.username}
                      </span>
                      <span className="text-xs text-gray-500">
                        @{account.username}
                      </span>
                    </div>
                    {account.bio && (
                      <p className="text-xs text-gray-500 mt-0.5 line-clamp-1">{account.bio}</p>
                    )}
                    {isSafeHref(account.url) ? (
                      <a
                        href={account.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-port-accent hover:underline mt-0.5 inline-flex items-center gap-1 break-all"
                      >
                        {account.url.replace(/^https?:\/\//, '')}
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    ) : account.url && (
                      <span className="text-xs text-gray-400 mt-0.5 block break-all">{account.url}</span>
                    )}
                    {/* Org-registry cross-link (#2147) */}
                    <div className="mt-1">
                      {orgLinks[account.id] ? (
                        <span
                          ref={account.id === lastLinkedId ? linkedRef : undefined}
                          className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 bg-port-success/15 text-port-success rounded border border-port-success/30"
                          title={`In org registry as "${orgLinks[account.id].orgName}"`}
                        >
                          <Building2 className="w-3 h-3" />
                          In org registry
                        </span>
                      ) : orgLinksRead.current && (
                        <button
                          onClick={() => handleAddToOrgRegistry(account)}
                          disabled={linkingId === account.id || !orgLinksReady}
                          className="inline-flex items-center gap-1 text-[10px] pointer-coarse:min-h-11 px-1.5 py-0.5 text-gray-400 hover:text-white border border-port-border rounded hover:bg-port-bg transition-colors disabled:opacity-50"
                          aria-label={`Add to org registry: ${accountName}`}
                          title="Track this account in the Privacy Center org registry"
                        >
                          {linkingId === account.id ? <BrailleSpinner /> : <Building2 className="w-3 h-3" />}
                          Add to org registry
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center gap-1 opacity-100 [@media(hover:hover)]:sm:opacity-0 sm:group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                    <button
                      ref={openerId === account.id ? openerRef : undefined}
                      onClick={(event) => openForm(event, account)}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center p-1.5 text-gray-400 hover:text-white rounded transition-colors"
                      title="Edit" aria-label={`Edit ${accountName}`}
                    >
                      <Edit3 className="w-4 h-4" />
                    </button>
                    <button
                      onClick={() => requestDelete(account.id)}
                      disabled={deleting === account.id}
                      className="p-1.5 text-gray-400 hover:text-red-400 rounded transition-colors min-h-[40px] min-w-[40px] pointer-coarse:min-h-11 pointer-coarse:min-w-11 flex items-center justify-center"
                      title="Remove" aria-label={`Remove ${accountName}`}
                    >
                      {deleting === account.id ? (
                        <BrailleSpinner />
                      ) : (
                        <Trash2 className="w-4 h-4" />
                      )}
                    </button>
                  </div>
                  </div>
                  {isConfirming(account.id) && (
                    <InlineConfirmRow
                      className="mt-2"
                      question="Disconnect this account? It will be removed from your digital identity profile. This cannot be undone."
                      confirmText="Disconnect"
                      confirmTitle="Confirm disconnect"
                      cancelTitle="Cancel"
                      onConfirm={() => confirmDelete(() => handleDelete(account.id))}
                      onCancel={cancelDelete}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      </div>
    </div>
  );
}

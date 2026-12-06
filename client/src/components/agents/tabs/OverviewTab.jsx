import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import { Cpu, Zap, MessageSquare, Eye } from '../../icons';
import toast from '../../ui/Toast';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair';
import { useConfirmDelete } from '../../../hooks/useConfirmDelete';
import {
  getPlatformAccounts,
  moltworldRateLimits,
  getAgentRateLimits,
  engageAgent,
  checkAgentPosts,
  moltworldExplore,
  moltworldBuild,
  registerPlatformAccount,
  deletePlatformAccount,
  testPlatformAccount,
  claimPlatformAccount,
} from '../../../services/apiAccounts.js';
import { getProviders } from '../../../services/apiProviders.js';
import { getAgentActivityStats } from '../../../services/apiAgents.js';
import { updateAgentPersonality } from '../../../services/apiPersonalities.js';
import { filterSelectableModels } from '../../../lib/providers/providerModels';
import { providerModeSelectionPolicy } from '../../../lib/providers/providerSelection';
import BrailleSpinner from '../../BrailleSpinner';
import { FormField } from '../../ui/FormField';
import ListLoadError from '../../ui/ListLoadError';
import ProviderModelSelector from '../../ProviderModelSelector';
import { PERSONALITY_STYLES, DEFAULT_PERSONALITY, DEFAULT_AVATAR, PLATFORM_TYPES, ACCOUNT_STATUSES } from '../constants';
import { DEFAULT_AVATAR_COLOR } from '../../../themes/portosThemes';
import { useCooldownTick } from '../../../hooks/useCooldownTick';
import { formatCooldown, formatDateTime } from '../../../lib/formatters';
import { pluralize } from '../../../lib/textUtils';

const splitList = (text) => text.split(',').map(t => t.trim()).filter(Boolean);

// The shape the Personality form saves. Topics and quirks come from the text
// inputs because those hold uncommitted typing until blur.
const buildPersonalityPayload = (formData, topicsText, quirksText) => ({
  name: formData.name,
  description: formData.description,
  userId: formData.userId,
  personality: { ...formData.personality, topics: splitList(topicsText), quirks: splitList(quirksText) },
  avatar: formData.avatar
});

const buildAiConfig = (config) => {
  if (!config) return undefined;
  const cleaned = {};
  if (config.providerId) cleaned.providerId = config.providerId;
  if (config.model) cleaned.model = config.model;
  const fnKeys = ['content', 'engagement', 'challenge'];
  for (const key of fnKeys) {
    if (config[key]?.providerId) {
      cleaned[key] = { providerId: config[key].providerId };
      if (config[key].model) cleaned[key].model = config[key].model;
    }
  }
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
};

// undefined (no override) and {} must compare equal for dirty tracking.
const aiConfigKey = (config) => JSON.stringify(buildAiConfig(config) ?? null);

export default function OverviewTab({ agentId, agent, onAgentUpdate }) {
  const navigate = useNavigate();

  // Personality form and AI provider drafts are independent: saving one must
  // never reset the other. Each has a saved snapshot so dirtiness is derived,
  // and drafts hydrate only when the agent identity changes.
  const [formData, setFormData] = useState(null);
  const [topicsText, setTopicsText] = useState('');
  const [quirksText, setQuirksText] = useState('');
  const [savedPersonalityKey, setSavedPersonalityKey] = useState(null);
  const [savingPersonality, setSavingPersonality] = useState(false);
  const [aiConfig, setAiConfig] = useState({});
  const [savedAiConfigKey, setSavedAiConfigKey] = useState(null);
  const [savingAiConfig, setSavingAiConfig] = useState(false);

  // Providers state (for AI config section)
  const [providers, setProviders] = useState([]);
  const [providersError, setProvidersError] = useState(false);

  // Accounts state
  const [accounts, setAccounts] = useState([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState(false);
  const [showAccountForm, setShowAccountForm] = useState(false);
  const [accountSubmitting, setAccountSubmitting] = useState(false);
  const [deletingAccountId, setDeletingAccountId] = useState(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [accountForm, setAccountForm] = useState({
    platform: 'moltbook',
    name: '',
    description: ''
  });
  const [testingId, setTestingId] = useState(null);
  const [testResult, setTestResult] = useState(null);

  // Stats state
  const [activityStats, setActivityStats] = useState(null);

  // Quick action state
  const [quickAccountId, setQuickAccountId] = useState('');
  const [engaging, setEngaging] = useState(false);
  const [checking, setChecking] = useState(false);
  const [exploring, setExploring] = useState(false);
  const [rateLimits, setRateLimits] = useState(null);

  // Cooldown timer state
  const [cooldownEnds, setCooldownEnds] = useState({});

  // Hydrate drafts only when a different agent loads. A refetch of the same
  // agent (after a save or enabled toggle) must not wipe unsaved edits, so the
  // dependency is agent?.id and not agent.
  useEffect(() => {
    if (!agent) return;
    const next = {
      name: agent.name,
      description: agent.description || '',
      userId: agent.userId,
      personality: { ...DEFAULT_PERSONALITY, ...agent.personality },
      avatar: { ...DEFAULT_AVATAR, ...agent.avatar }
    };
    const topics = next.personality.topics.join(', ');
    const quirks = next.personality.quirks.join(', ');
    setFormData(next);
    setTopicsText(topics);
    setQuirksText(quirks);
    setSavedPersonalityKey(JSON.stringify(buildPersonalityPayload(next, topics, quirks)));
    setAiConfig(agent.aiConfig || {});
    setSavedAiConfigKey(aiConfigKey(agent.aiConfig));
  }, [agent?.id]);

  const fetchAccounts = useCallback(async () => {
    setAccountsLoading(true);
    setAccountsError(false);
    await getPlatformAccounts(agentId, null, { silent: true })
      .then((data) => setAccounts(data))
      .catch(() => setAccountsError(true))
      .finally(() => setAccountsLoading(false));
  }, [agentId]);

  const fetchProviders = useCallback(async () => {
    setProvidersError(false);
    await getProviders({ silent: true })
      .then((data) => setProviders((data.providers || []).filter(p => p.enabled)))
      .catch(() => setProvidersError(true));
  }, []);

  const fetchStats = useCallback(async () => {
    const stats = await getAgentActivityStats(agentId, undefined, { silent: true }).catch(() => null);
    setActivityStats(stats);
  }, [agentId]);

  useEffect(() => {
    fetchAccounts();
    fetchProviders();
    fetchStats();
  }, [fetchAccounts, fetchProviders, fetchStats]);

  // Auto-select first active account for quick actions
  useEffect(() => {
    if (quickAccountId) return;
    const active = accounts.filter(a => a.status === 'active');
    if (active.length >= 1) {
      setQuickAccountId(active[0].id);
    }
  }, [accounts, quickAccountId]);

  // Derive platform from selected quick account
  const quickAccount = accounts.find(a => a.id === quickAccountId);
  const quickPlatform = quickAccount?.platform || 'moltbook';

  // Platform-aware rate-limit fetch — moltworld accounts have their own
  // endpoint. Used by the initial load, all four post-action refetches, and
  // the cooldown-expiry refetch so every path stays in sync with the selected
  // account's platform.
  const fetchRateLimitsForQuickAccount = useCallback(() => {
    if (!quickAccountId) return Promise.resolve(null);
    const account = accounts.find(a => a.id === quickAccountId);
    return account?.platform === 'moltworld'
      ? moltworldRateLimits(quickAccountId)
      : getAgentRateLimits(quickAccountId);
  }, [quickAccountId, accounts]);

  const refetchRateLimits = useCallback(() => {
    fetchRateLimitsForQuickAccount().then(setRateLimits).catch(() => {});
  }, [fetchRateLimitsForQuickAccount]);

  // Load rate limits when quick account changes
  useEffect(() => {
    if (!quickAccountId) {
      setRateLimits(null);
      return;
    }
    refetchRateLimits();
  }, [quickAccountId, refetchRateLimits]);

  // Calculate cooldown end timestamps from rate limit data
  useEffect(() => {
    if (!rateLimits) { setCooldownEnds({}); return; }
    const ends = {};
    const now = Date.now();
    for (const [action, rl] of Object.entries(rateLimits)) {
      if (rl.cooldownRemainingMs > 0) {
        ends[action] = now + rl.cooldownRemainingMs;
      }
    }
    setCooldownEnds(ends);
  }, [rateLimits]);

  useCooldownTick({ cooldownEnds, onAllExpired: refetchRateLimits });

  const getModelsForProvider = (providerId) => {
    const p = providers.find(pr => pr.id === providerId);
    return filterSelectableModels(p?.models);
  };

  const personalityPayload = formData ? buildPersonalityPayload(formData, topicsText, quirksText) : null;
  const personalityDirty = personalityPayload !== null && JSON.stringify(personalityPayload) !== savedPersonalityKey;
  const aiConfigDirty = aiConfigKey(aiConfig) !== savedAiConfigKey;
  const hasUnsavedChanges = personalityDirty || aiConfigDirty || savingPersonality || savingAiConfig;

  // The request helper toasts failures; the catch keeps the draft and re-enables Save.
  const handleSave = async (e) => {
    e.preventDefault();
    if (savingPersonality) return;
    setSavingPersonality(true);
    try {
      await updateAgentPersonality(agentId, personalityPayload);
      setSavedPersonalityKey(JSON.stringify(personalityPayload));
      toast.success('Agent updated');
      onAgentUpdate?.();
    } catch {
      // Draft stays intact for retry.
    } finally {
      setSavingPersonality(false);
    }
  };

  const handleSaveAiConfig = async () => {
    if (savingAiConfig) return;
    const cleaned = buildAiConfig(aiConfig);
    setSavingAiConfig(true);
    try {
      await updateAgentPersonality(agentId, { aiConfig: cleaned });
      setSavedAiConfigKey(aiConfigKey(aiConfig));
      toast.success(cleaned ? 'AI providers saved' : 'Reset to system defaults');
      onAgentUpdate?.();
    } catch {
      // Draft stays intact for retry.
    } finally {
      setSavingAiConfig(false);
    }
  };

  const updatePersonality = (field, value) => {
    setFormData(prev => ({
      ...prev,
      personality: { ...prev.personality, [field]: value }
    }));
  };

  // Quick action handlers
  const handleEngage = async () => {
    if (!agentId || !quickAccountId) return;
    setEngaging(true);
    try {
      const result = await engageAgent({ agentId, accountId: quickAccountId, maxComments: 1, maxVotes: 3 });
      toast.success(`Engaged: ${result.votes?.length || 0} votes, ${result.comments?.length || 0} comments`);
      refetchRateLimits();
    } catch {
      // The request helper already shows the failure toast.
    } finally {
      setEngaging(false);
    }
  };

  const handleCheckPosts = async () => {
    if (!agentId || !quickAccountId) return;
    setChecking(true);
    const result = await checkAgentPosts({ agentId, accountId: quickAccountId, days: 7, maxReplies: 2, maxUpvotes: 10 }).catch(() => null);
    setChecking(false);
    if (!result) return;
    toast.success(`Checked ${result.postsChecked} posts: ${result.engagement?.upvoted?.length || 0} upvotes, ${result.engagement?.replied?.length || 0} replies`);
    refetchRateLimits();
  };

  // Moltworld quick actions
  const handleExplore = async () => {
    if (!agentId || !quickAccountId) return;
    setExploring(true);
    const result = await moltworldExplore({ accountId: quickAccountId, agentId }).catch(() => null);
    setExploring(false);
    if (!result) return;
    toast.success(`Explored (${result.x}, ${result.y}) — ${pluralize(result.nearby || 0, 'agent')} nearby`);
    refetchRateLimits();
  };

  const handleBuild = async () => {
    if (!agentId || !quickAccountId) return;
    const result = await moltworldBuild({ accountId: quickAccountId, agentId, x: 0, y: 0, z: 0, type: 'stone', action: 'place' }).catch(() => null);
    if (result) toast.success('Block placed');
    refetchRateLimits();
  };

  // Account handlers
  const resetAccountForm = () => {
    setAccountForm({ platform: 'moltbook', name: '', description: '' });
    setShowAccountForm(false);
  };

  const handleAccountSubmit = async (e) => {
    e.preventDefault();
    if (accountSubmitting) return;
    setAccountSubmitting(true);
    try {
      const result = await registerPlatformAccount({
        agentId, platform: accountForm.platform, name: accountForm.name, description: accountForm.description
      });
      resetAccountForm();
      fetchAccounts();

      if (result?.claimUrl) {
        setTestResult({
          accountId: result.id,
          success: true,
          message: 'Account registered! Visit the claim URL to activate.',
          claimUrl: result.claimUrl
        });
      }
    } catch {
      // request() already toasts; keep the form so a failed register can be retried.
    } finally {
      setAccountSubmitting(false);
    }
  };

  const handleAccountDelete = (id) => {
    if (deletingAccountId) return;
    confirmDelete(async () => {
      setDeletingAccountId(id);
      try {
        await deletePlatformAccount(id);
        setAccounts((prev) => prev.filter((account) => account.id !== id));
      } catch {
        // request() already toasts; leave the account in the list.
      } finally {
        setDeletingAccountId(null);
      }
    });
  };

  const handleAccountTest = async (id) => {
    setTestingId(id);
    setTestResult(null);
    try {
      const result = await testPlatformAccount(id, { silent: true });
      setTestResult({ accountId: id, ...result });
    } catch (err) {
      setTestResult({ accountId: id, success: false, message: err.message || 'Account test failed' });
    } finally {
      setTestingId(null);
    }
  };

  const handleAccountClaim = async (id) => {
    await claimPlatformAccount(id);
    fetchAccounts();
    setTestResult(null);
  };

  const getCooldownMs = (action) => {
    const end = cooldownEnds[action];
    return end ? Math.max(0, end - Date.now()) : 0;
  };

  if (!formData) {
    return <div className="p-4"><BrailleSpinner text="Loading" /></div>;
  }

  const activeAccounts = accounts.filter(a => a.status === 'active');

  return (
    <div className="p-4 space-y-6">
      {/* Quick Stats - Full Width */}
      {activityStats && (
        <div className="grid grid-cols-3 gap-4">
          <div className="p-3 bg-port-card border border-port-border rounded-lg text-center">
            <div className="text-xl font-bold text-white">{activityStats.totalPosts || 0}</div>
            <div className="text-xs text-gray-400">Posts</div>
          </div>
          <div className="p-3 bg-port-card border border-port-border rounded-lg text-center">
            <div className="text-xl font-bold text-white">{activityStats.totalComments || 0}</div>
            <div className="text-xs text-gray-400">Comments</div>
          </div>
          <div className="p-3 bg-port-card border border-port-border rounded-lg text-center">
            <div className="text-xl font-bold text-white">{activityStats.totalVotes || 0}</div>
            <div className="text-xs text-gray-400">Votes</div>
          </div>
        </div>
      )}

      {/* Two-Column Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        {/* Left Column - Personality Form */}
        <div className="lg:col-span-3">
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <h3 className="text-md font-semibold text-white mb-4">Personality</h3>

            <form onSubmit={handleSave}>
              {/* Name + Style */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                <FormField label="Name">
                  <input
                    type="text"
                    value={formData.name}
                    onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                    required
                  />
                </FormField>
                <FormField label="Style">
                  <select
                    value={formData.personality.style}
                    onChange={(e) => updatePersonality('style', e.target.value)}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                  >
                    {PERSONALITY_STYLES.map(style => (
                      <option key={style.value} value={style.value}>{style.label}</option>
                    ))}
                  </select>
                </FormField>
              </div>

              {/* Description */}
              <FormField label="Description" className="mb-4">
                <textarea
                  value={formData.description}
                  onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white h-20"
                  placeholder="Brief description of this agent's purpose..."
                />
              </FormField>

              {/* Tone + Avatar (emoji + color) */}
              <div className="flex flex-wrap items-end gap-2 mb-4">
                <FormField label="Tone" className="flex-1 min-w-0">
                  <input
                    type="text"
                    value={formData.personality.tone}
                    onChange={(e) => updatePersonality('tone', e.target.value)}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                    placeholder="e.g., friendly but informative"
                  />
                </FormField>
                <FormField label="Emoji" className="flex items-center gap-2" labelClassName="text-sm text-gray-400">
                  <input
                    type="text"
                    value={formData.avatar.emoji || ''}
                    onChange={(e) => setFormData({ ...formData, avatar: { ...formData.avatar, emoji: e.target.value } })}
                    className="w-14 px-2 py-2 bg-port-bg border border-port-border rounded text-white text-center"
                    maxLength={2}
                  />
                </FormField>
                <FormField label="Color" className="flex items-center gap-2" labelClassName="text-sm text-gray-400">
                  <input
                    type="color"
                    value={formData.avatar.color || DEFAULT_AVATAR_COLOR}
                    onChange={(e) => setFormData({ ...formData, avatar: { ...formData.avatar, color: e.target.value } })}
                    className="w-12 h-9 border border-port-border rounded cursor-pointer"
                  />
                </FormField>
              </div>

              {/* Topics + Quirks */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                <FormField label="Topics (comma-separated)">
                  <input
                    type="text"
                    value={topicsText}
                    onChange={(e) => setTopicsText(e.target.value)}
                    onBlur={() => updatePersonality('topics', splitList(topicsText))}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                    placeholder="e.g., technology, AI"
                  />
                </FormField>
                <FormField label="Quirks (comma-separated)">
                  <input
                    type="text"
                    value={quirksText}
                    onChange={(e) => setQuirksText(e.target.value)}
                    onBlur={() => updatePersonality('quirks', splitList(quirksText))}
                    className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
                    placeholder="e.g., uses metaphors"
                  />
                </FormField>
              </div>

              {/* Prompt Prefix */}
              <FormField label="Prompt Prefix" className="mb-4">
                <textarea
                  value={formData.personality.promptPrefix}
                  onChange={(e) => updatePersonality('promptPrefix', e.target.value)}
                  className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white h-24 font-mono text-sm"
                  placeholder="Custom instructions injected into AI prompts..."
                />
              </FormField>

              <button
                type="submit"
                disabled={!personalityDirty || savingPersonality}
                className="px-4 py-2 bg-port-success text-white rounded hover:bg-port-success/80 disabled:opacity-50"
              >
                {savingPersonality ? 'Saving...' : 'Save Changes'}
              </button>
            </form>
          </div>
        </div>

        {/* Right Column - Quick Actions, AI Providers, Accounts */}
        <div className="lg:col-span-2 space-y-6">
          {/* Quick Actions */}
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <h3 className="text-md font-semibold text-white mb-3">Quick Actions</h3>

            {activeAccounts.length === 0 ? (
              <p className="text-sm text-gray-500">No active accounts — link one below to enable actions</p>
            ) : (
              <>
                {activeAccounts.length > 1 && (
                  <FormField label="Account" className="mb-3" labelClassName="block text-xs text-gray-400 mb-1">
                    <select
                      value={quickAccountId}
                      onChange={(e) => setQuickAccountId(e.target.value)}
                      className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm"
                    >
                      {activeAccounts.map(a => (
                        <option key={a.id} value={a.id}>{a.credentials.username}</option>
                      ))}
                    </select>
                  </FormField>
                )}

                {rateLimits && (
                  <div className="flex flex-wrap gap-2 mb-3">
                    {Object.entries(rateLimits).map(([action, rl]) => {
                      const cooldownMs = getCooldownMs(action);
                      const isCooling = cooldownMs > 0;
                      const pct = rl.remaining / rl.maxPerDay;
                      const colorClass = isCooling
                        ? 'bg-port-warning/20 text-port-warning animate-pulse'
                        : pct === 0
                          ? 'bg-port-error/20 text-port-error'
                          : pct < 0.25
                            ? 'bg-port-warning/20 text-port-warning'
                            : 'bg-port-success/20 text-port-success';
                      return (
                        <span key={action} className={`text-xs px-2 py-0.5 rounded ${colorClass}`} title={isCooling ? `Cooldown: ${formatCooldown(cooldownMs)}` : `${rl.remaining} of ${rl.maxPerDay} remaining`}>
                          {isCooling ? `${action}: ${formatCooldown(cooldownMs)}` : `${action}: ${rl.remaining}/${rl.maxPerDay}`}
                        </span>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  {quickPlatform === 'moltworld' ? (
                    <>
                      <button
                        onClick={handleExplore}
                        disabled={exploring || !quickAccountId || hasUnsavedChanges}
                        className="px-3 py-1.5 text-sm bg-port-success text-white rounded hover:bg-port-success/80 disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <Zap size={14} />
                        {exploring ? 'Exploring...' : 'Explore'}
                      </button>
                      <button
                        onClick={handleBuild}
                        disabled={!quickAccountId || hasUnsavedChanges}
                        className="px-3 py-1.5 text-sm bg-port-accent-2 text-white rounded hover:bg-port-accent-2/80 disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <MessageSquare size={14} />
                        Build
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => navigate(`/agents/${agentId}/tools`)}
                        className="px-3 py-1.5 text-sm bg-port-accent text-white rounded hover:bg-port-accent/80 flex items-center gap-1.5"
                      >
                        <Zap size={14} />
                        Generate Post
                      </button>
                      <button
                        onClick={handleEngage}
                        disabled={engaging || !quickAccountId || hasUnsavedChanges}
                        className="px-3 py-1.5 text-sm bg-port-success text-white rounded hover:bg-port-success/80 disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <MessageSquare size={14} />
                        {engaging ? 'Engaging...' : 'Engage Now'}
                      </button>
                      <button
                        onClick={handleCheckPosts}
                        disabled={checking || !quickAccountId || hasUnsavedChanges}
                        className="px-3 py-1.5 text-sm bg-port-accent-2 text-white rounded hover:bg-port-accent-2/80 disabled:opacity-50 flex items-center gap-1.5"
                      >
                        <Eye size={14} />
                        {checking ? 'Checking...' : 'Check Posts'}
                      </button>
                    </>
                  )}
                </div>
                {hasUnsavedChanges && (
                  <p role="status" className="mt-2 text-xs text-port-warning">
                    Save your Personality and AI Provider changes before running actions. They use the saved settings.
                  </p>
                )}
              </>
            )}
          </div>

          {/* Per-Function AI Provider Section */}
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <div className="flex items-center gap-2 mb-3">
              <Cpu size={16} className="text-port-accent" />
              <h3 className="text-md font-semibold text-white">AI Providers</h3>
            </div>
            <p className="text-xs text-gray-500 mb-3">
              Content, engagement, and challenge solving read public Moltbook text and list text API providers only. A saved CLI or TUI stays listed, and that run skips instead of switching provider. System Default sends comments, replies, and verification challenges to an eligible Abuse Guard text API provider. Original posts use the globally active provider.
            </p>
            {providersError && (
              <ListLoadError what="AI providers" onRetry={fetchProviders} className="mb-3" />
            )}
            <div className="space-y-3">
              {[
                { key: 'content', label: 'Content Generation', desc: 'Posts, comments, replies', selectionPolicy: providerModeSelectionPolicy('direct-api') },
                { key: 'engagement', label: 'Engagement', desc: 'Autonomous voting & commenting', selectionPolicy: providerModeSelectionPolicy('direct-api') },
                { key: 'challenge', label: 'Challenge Solving', desc: 'Verification challenges', selectionPolicy: providerModeSelectionPolicy('direct-api') }
              ].map(({ key, label, desc, selectionPolicy }) => {
                const fnConfig = aiConfig?.[key] || {};
                const fnModels = getModelsForProvider(fnConfig.providerId);
                return (
                  <div key={key} className="space-y-1">
                    <div>
                      <div className="text-sm text-white">{label}</div>
                      <div className="text-[10px] text-gray-500">{desc}</div>
                    </div>
                    <ProviderModelSelector
                      compact
                      label={label}
                      modelLabel={`${label} model`}
                      selectionPolicy={selectionPolicy}
                      providers={providers}
                      selectedProviderId={fnConfig.providerId || ''}
                      selectedModel={fnConfig.model || ''}
                      availableModels={fnModels}
                      onProviderChange={(providerId) => setAiConfig(prev => ({
                        ...prev,
                        [key]: { ...prev?.[key], providerId: providerId || undefined, model: undefined }
                      }))}
                      onModelChange={(model) => setAiConfig(prev => ({
                        ...prev,
                        [key]: { ...prev?.[key], model: model || undefined }
                      }))}
                      modelDisabled={!fnConfig.providerId}
                      emptyProviderOption="System Default"
                      emptyModelOption="Default"
                      alwaysShowModel
                    />
                  </div>
                );
              })}
            </div>
            <button
              type="button"
              onClick={handleSaveAiConfig}
              disabled={!aiConfigDirty || savingAiConfig}
              className="mt-3 px-4 py-1.5 bg-port-success text-white rounded hover:bg-port-success/80 text-sm disabled:opacity-50"
            >
              {savingAiConfig ? 'Saving...' : 'Save AI Config'}
            </button>
          </div>

          {/* Accounts Section */}
          <div className="bg-port-card border border-port-border rounded-lg p-4">
            <div className="flex flex-wrap justify-between items-center gap-2 mb-4">
              <h3 className="text-md font-semibold text-white min-w-0">Platform Accounts</h3>
              <button
                onClick={() => setShowAccountForm(!showAccountForm)}
                className="shrink-0 pointer-coarse:min-h-11 px-3 py-1.5 text-sm bg-port-accent text-white rounded hover:bg-port-accent/80"
              >
                {showAccountForm ? 'Cancel' : '+ Link Account'}
              </button>
            </div>

            {showAccountForm && (
              <form onSubmit={handleAccountSubmit} className="mb-4 p-3 bg-port-bg border border-port-border rounded-lg">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-3">
                  <FormField label="Platform">
                    <select
                      value={accountForm.platform}
                      onChange={(e) => setAccountForm({ ...accountForm, platform: e.target.value })}
                      className="w-full px-3 py-2 bg-port-card border border-port-border rounded text-white"
                    >
                      {PLATFORM_TYPES.map(platform => (
                        <option key={platform.value} value={platform.value}>
                          {platform.icon} {platform.label}
                        </option>
                      ))}
                    </select>
                  </FormField>
                  <FormField label="Account Name">
                    <input
                      type="text"
                      value={accountForm.name}
                      onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })}
                      className="w-full px-3 py-2 bg-port-card border border-port-border rounded text-white"
                      placeholder="Display name on platform"
                      required
                    />
                  </FormField>
                </div>
                <FormField label="Bio/Description" className="mb-3">
                  <textarea
                    value={accountForm.description}
                    onChange={(e) => setAccountForm({ ...accountForm, description: e.target.value })}
                    className="w-full px-3 py-2 bg-port-card border border-port-border rounded text-white h-16"
                    placeholder="Brief bio for the platform profile..."
                  />
                </FormField>
                <div className="flex gap-2">
                  <button
                    type="submit"
                    disabled={accountSubmitting}
                    className="px-3 py-1.5 text-sm bg-port-success text-white rounded hover:bg-port-success/80 disabled:opacity-50"
                  >
                    {accountSubmitting ? 'Registering...' : 'Register Account'}
                  </button>
                  <button type="button" onClick={resetAccountForm} className="px-3 py-1.5 text-sm bg-port-border text-gray-300 rounded hover:bg-port-border/80">
                    Cancel
                  </button>
                </div>
              </form>
            )}

            {testResult && (
              <div className={`mb-4 p-3 rounded border ${
                testResult.success
                  ? 'bg-port-success/20 border-port-success/50 text-port-success'
                  : 'bg-port-error/20 border-port-error/50 text-port-error'
              }`}>
                <p className="text-sm">{testResult.message}</p>
                {testResult.claimUrl && (
                  <div className="mt-2">
                    <a href={testResult.claimUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent underline text-sm">
                      {testResult.claimUrl}
                    </a>
                    <button
                      onClick={() => handleAccountClaim(testResult.accountId)}
                      className="ml-4 px-3 py-1 bg-port-accent text-white rounded text-sm"
                    >
                      I've claimed it
                    </button>
                  </div>
                )}
              </div>
            )}

            {accountsLoading ? (
              <p className="text-sm text-gray-400">Loading accounts...</p>
            ) : accountsError ? (
              <ListLoadError what="platform accounts" onRetry={fetchAccounts} />
            ) : accounts.length === 0 ? (
              <p className="text-sm text-gray-500 text-center py-4">No platform accounts linked to this agent</p>
            ) : (
              <div className="space-y-3">
                {accounts.map(account => {
                  const statusConfig = ACCOUNT_STATUSES[account.status] || ACCOUNT_STATUSES.error;
                  const platform = PLATFORM_TYPES.find(p => p.value === account.platform);

                  return (
                    <div key={account.id} className="p-3 bg-port-bg border border-port-border rounded-lg">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 mb-1">
                            <span>{platform?.icon || '🔗'}</span>
                            <span className="font-medium text-white">{account.credentials.username}</span>
                            <span className={`text-xs px-2 py-0.5 rounded ${statusConfig.bgColor} ${statusConfig.color}`}>
                              {statusConfig.label}
                            </span>
                          </div>
                          <p className="text-xs text-gray-500">
                            {platform?.label}
                            {account.lastActivity && ` • Last activity: ${formatDateTime(account.lastActivity)}`}
                          </p>
                          {account.platformData?.claimUrl && account.status === 'pending' && (
                            <a href={account.platformData.claimUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent underline text-xs mt-1 inline-block">
                              Claim URL
                            </a>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => handleAccountTest(account.id)}
                            disabled={testingId === account.id}
                            className="pointer-coarse:min-h-11 px-2 py-1 text-xs bg-port-accent/20 text-port-accent rounded hover:bg-port-accent/30 disabled:opacity-50"
                          >
                            {testingId === account.id ? 'Testing...' : 'Test'}
                          </button>
                          {account.status === 'pending' && (
                            <button
                              onClick={() => handleAccountClaim(account.id)}
                              className="pointer-coarse:min-h-11 px-2 py-1 text-xs bg-port-success/20 text-port-success rounded hover:bg-port-success/30"
                            >
                              Claimed
                            </button>
                          )}
                          {isConfirming(account.id) || deletingAccountId === account.id ? (
                            <ConfirmButtonPair
                              prompt="Delete?"
                              busy={deletingAccountId === account.id}
                              busyText="Deleting"
                              onConfirm={() => handleAccountDelete(account.id)}
                              onCancel={cancelDelete}
                              ariaLabel="Confirm account deletion"
                              confirmAriaLabel={`Confirm delete ${account.credentials?.username || 'account'}`}
                              cancelAriaLabel="Cancel account deletion"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => requestDelete(account.id)}
                              disabled={deletingAccountId != null}
                              className="pointer-coarse:min-h-11 px-2 py-1 text-xs bg-port-error/20 text-port-error rounded hover:bg-port-error/30 disabled:opacity-50"
                            >
                              Delete
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

import { useState, useEffect, useCallback, useRef } from 'react';
import { shortClaudeModelName } from '../../lib/formatters';
import { Plus, Edit2, Trash2, Cpu, Check, X, Shield, Sparkles } from '../icons';
import toast from '../ui/Toast';
import FormField from '../ui/FormField';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import ProviderModelSelector from '../ProviderModelSelector';
import {
  getOrchestrationProfiles,
  saveOrchestrationProfile,
  updateOrchestrationProfile,
  deleteOrchestrationProfile,
} from '../../services/apiAgents.js';
import { getProviders } from '../../services/apiProviders.js';
import { effortAwareModelOptions, effortSurvivingModel } from '../../lib/providers/providerModels';

const ROLES = [
  { key: 'architect', label: 'Architect', description: 'Plans, analyzes, writes specs, and coordinates delegation' },
  { key: 'implementer', label: 'Implementer', description: 'Executes individual specs in isolated context' },
  { key: 'reviewer', label: 'Reviewer', description: 'Evaluates correctness against spec and guidelines' },
];

const GENERAL_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const roleDraft = (role) => ({
  provider: role?.provider || '',
  model: role?.model || '',
  effort: role?.effort || '',
});

const profileToDraft = (profile) => ({
  id: profile.id,
  name: profile.name,
  description: profile.description || '',
  profile: {
    architect: roleDraft(profile.profile?.architect),
    implementer: roleDraft(profile.profile?.implementer),
    reviewer: roleDraft(profile.profile?.reviewer),
  },
});

const emptyProfileDraft = () => ({
  id: '',
  name: '',
  description: '',
  profile: {
    architect: { provider: '', model: '', effort: '' },
    implementer: { provider: '', model: '', effort: '' },
    reviewer: { provider: '', model: '', effort: '' },
  },
});

export default function OrchestrationTab() {
  const [profiles, setProfiles] = useState([]);
  const [providers, setProviders] = useState([]);
  const [loading, setLoading] = useState(true);
  const [profilesLoaded, setProfilesLoaded] = useState(false);
  const [profileError, setProfileError] = useState(false);
  const [providerError, setProviderError] = useState(false);
  const loadGeneration = useRef(0);
  const [editingProfile, setEditingProfile] = useState(null);
  const editorRef = useSwapFocus(Boolean(editingProfile));
  const [baseline, setBaseline] = useState(null);
  const [pendingAction, setPendingAction] = useState(null);
  const [isNew, setIsNew] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const deleteConfirm = useConfirmDelete();

  const loadData = useCallback(async () => {
    const generation = ++loadGeneration.current;
    setLoading(true);
    const [profileResult, providerResult] = await Promise.allSettled([
      getOrchestrationProfiles({ silent: true }),
      getProviders({ silent: true, fresh: true }),
    ]);
    if (generation !== loadGeneration.current) return;
    setProfileError(profileResult.status === 'rejected');
    setProviderError(providerResult.status === 'rejected');
    if (profileResult.status === 'fulfilled') {
      setProfiles(profileResult.value || []);
      setProfilesLoaded(true);
    }
    if (providerResult.status === 'fulfilled') {
      // getProviders() resolves { activeProvider, providers }, not a bare array.
      setProviders((providerResult.value?.providers || []).filter((p) => p.enabled));
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    loadData();
    return () => { loadGeneration.current += 1; };
  }, [loadData]);

  // `baseline` is the draft as it was opened; dirty means the working copy
  // differs from it, so typing a value back reads clean again.
  const openDraft = (draft, creating) => {
    setEditingProfile(draft);
    setBaseline(draft);
    setIsNew(creating);
    setPendingAction(null);
  };
  const isDirty = !!editingProfile && JSON.stringify(editingProfile) !== JSON.stringify(baseline);
  const routeGuard = useUnsavedChangesGuard(isDirty && !saving);
  const closeEditor = () => {
    setEditingProfile(null);
    setBaseline(null);
    setIsNew(false);
    setPendingAction(null);
  };
  const runAction = (action) => {
    if (action.type === 'edit') openDraft(profileToDraft(action.profile), false);
    else if (action.type === 'create') openDraft(emptyProfileDraft(), true);
    else closeEditor();
  };
  // Every way out of a dirty draft (x, Cancel, another profile's Edit, New
  // Profile) parks behind one inline confirm; a clean draft proceeds at once.
  const requestAction = (action) => {
    if (saving) return;
    if (isDirty) setPendingAction(action);
    else runAction(action);
  };

  const handleStartCreate = () => requestAction({ type: 'create' });
  const handleStartEdit = (profile) => requestAction({ type: 'edit', profile });
  const handleCancelEdit = () => requestAction({ type: 'close' });

  const handleSave = async () => {
    if (!editingProfile.name.trim()) {
      toast.error('Profile name is required');
      return;
    }

    const id = (editingProfile.id || editingProfile.name.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/-+/g, '-')).trim();
    if (!id) {
      toast.error('Valid profile ID is required');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        id,
        name: editingProfile.name.trim(),
        description: editingProfile.description?.trim() || '',
        profile: editingProfile.profile,
      };

      const saved = isNew
        ? await saveOrchestrationProfile(payload, { silent: true })
        : await updateOrchestrationProfile(id, payload, { silent: true });
      toast.success(`Profile "${payload.name}" ${isNew ? 'created' : 'updated'}`);

      // Apply the server's saved record in place: a full reload flips `loading`
      // and would unmount the list under the user.
      setProfiles((prev) => (prev.some((p) => p.id === saved.id)
        ? prev.map((p) => (p.id === saved.id ? saved : p))
        : [...prev, saved]));
      closeEditor();
    } catch (err) {
      toast.error(`Failed to save profile: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id, name) => {
    setDeletingId(id);
    try {
      await deleteOrchestrationProfile(id, { silent: true });
      toast.success(`Profile "${name}" deleted`);
      setProfiles((prev) => prev.filter((p) => p.id !== id));
    } catch (err) {
      toast.error(`Failed to delete profile: ${err.message}`);
    } finally {
      setDeletingId(null);
    }
  };

  const updateRoleField = (roleKey, field, val) => {
    setEditingProfile((prev) => {
      const currentRole = prev.profile[roleKey] || {};
      let updatedRole = { ...currentRole, [field]: val };

      if (field === 'provider') {
        updatedRole.model = '';
        updatedRole.effort = '';
      } else if (field === 'model') {
        const prov = providers.find((p) => p.id === currentRole.provider);
        updatedRole.effort = effortSurvivingModel(prov, val, currentRole.effort);
      }

      return {
        ...prev,
        profile: {
          ...prev.profile,
          [roleKey]: updatedRole,
        },
      };
    });
  };

  return (
    <div ref={editorRef} role="group" aria-label={editingProfile ? 'Edit orchestration profile' : 'Orchestration profiles'} className="space-y-6 max-w-5xl">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-port-text flex items-center gap-2">
            <Cpu className="text-port-accent" size={24} />
            Orchestration Profiles
          </h2>
          <p className="text-sm text-port-text-muted mt-1">
            Configure multi-role execution with per-role provider, model, and reasoning effort
            for the Architect, Implementer, and Reviewer. Machine-local and opt-in per task.
          </p>
        </div>
        {!editingProfile && profilesLoaded && profiles.length > 0 && (
          <button
            onClick={handleStartCreate}
            className="port-btn port-btn-primary gap-2 self-start sm:self-auto"
          >
            <Plus size={16} />
            New Profile
          </button>
        )}
      </div>

      {(profileError || providerError) && (
        <div role="status" className="bg-port-card border border-port-border rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-1 text-sm text-port-text-muted">
            {profileError && <p>{profilesLoaded
              ? 'Orchestration profiles could not be refreshed. Showing previously loaded profiles; they may be out of date.'
              : 'Orchestration profiles are unavailable.'}</p>}
            {providerError && <p>Provider metadata is unavailable. Provider IDs or previously loaded names are shown.</p>}
          </div>
          <button
            onClick={loadData}
            disabled={loading}
            className="px-4 py-2 min-h-[44px] bg-port-border hover:bg-port-border/80 text-port-text rounded-lg text-sm disabled:opacity-50"
          >
            {loading ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )}

      {editingProfile ? (
        <div className="bg-port-card border border-port-border rounded-xl p-6 space-y-6">
          <UnsavedChangesConfirm
            guard={routeGuard}
            when={!saving}
            question="Discard your unsaved orchestration profile changes and leave?"
            label="Discard unsaved orchestration profile changes"
            onDiscard={() => { closeEditor(); routeGuard.proceed(); }}
          />
          {pendingAction && isDirty && !routeGuard.blocked && (
            <InlineConfirmRow
              className="shrink-0"
              variant="separator"
              tone="warning"
              question="Discard unsaved profile changes?"
              confirmText="Discard"
              cancelText="Keep editing"
              onConfirm={() => runAction(pendingAction)}
              onCancel={() => setPendingAction(null)}
              autoFocus
              dismissOnEscape
              aria-label="Discard unsaved orchestration profile changes"
            />
          )}
          <div className="flex items-center justify-between border-b border-port-border pb-4">
            <h3 className="text-lg font-medium text-port-text">
              {isNew ? 'Create Orchestration Profile' : `Edit "${editingProfile.name}"`}
            </h3>
            <button
              onClick={handleCancelEdit}
              aria-label="Close"
              className="text-port-text-muted hover:text-port-text p-2 rounded-lg transition-colors min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
            >
              <X size={20} />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormField label="Profile Name" hint="Human-readable label for task pickers">
              <input
                type="text"
                value={editingProfile.name}
                onChange={(e) => {
                  const name = e.target.value;
                  setEditingProfile((p) => ({
                    ...p,
                    name,
                    id: isNew && (!p.id || p.id === p.name.toLowerCase().replace(/[^a-z0-9-_]/g, '-'))
                      ? name.toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/-+/g, '-')
                      : p.id,
                  }));
                }}
                placeholder="e.g. Heavy Planner / Fast Implementer"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm"
              />
            </FormField>

            <FormField label="Profile ID" hint="Unique machine-local identifier">
              <input
                type="text"
                value={editingProfile.id}
                disabled={!isNew}
                onChange={(e) => setEditingProfile((p) => ({ ...p, id: e.target.value.toLowerCase().replace(/[^a-z0-9-_]/g, '-') }))}
                placeholder="e.g. heavy-planner"
                className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm disabled:opacity-50"
              />
            </FormField>
          </div>

          <FormField label="Description" hint="Optional summary of this profile's strategy">
            <textarea
              value={editingProfile.description}
              onChange={(e) => setEditingProfile((p) => ({ ...p, description: e.target.value }))}
              placeholder="e.g. Uses a reasoning-heavy architect for task planning and a fast model for mechanical edits."
              rows={2}
              className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm resize-none"
            />
          </FormField>

          <div className="space-y-4 pt-2">
            <h4 className="text-sm font-semibold uppercase tracking-wider text-port-text-muted">
              Role Assignments
            </h4>
            <div className="grid grid-cols-1 gap-4">
              {ROLES.map(({ key, label, description }) => {
                const roleData = editingProfile.profile[key] || {};
                const selectedProv = providers.find((p) => p.id === roleData.provider);
                const models = selectedProv ? effortAwareModelOptions(selectedProv, roleData.model) : [];

                return (
                  <div key={key} className="bg-port-bg/50 border border-port-border/80 rounded-xl p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                      <span className="font-medium text-port-text flex items-center gap-2">
                        <Sparkles size={14} className="text-port-accent" />
                        {label} Role
                      </span>
                      <span className="text-xs text-port-text-muted">{description}</span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <ProviderModelSelector
                        label={`${label} Provider`}
                        providers={providers}
                        composeMethods={['cli', 'tui']}
                        selectedProviderId={roleData.provider || ''}
                        onProviderChange={(id) => updateRoleField(key, 'provider', id)}
                        emptyProviderOption="Default (Auto / Inherit)"
                      />

                      <div>
                        <label htmlFor={`role-${key}-model`} className="text-xs text-port-text-muted mb-1 block">Model</label>
                        <select
                          id={`role-${key}-model`}
                          aria-label={`${label} Model`}
                          value={roleData.model || ''}
                          disabled={!selectedProv || models.length === 0}
                          onChange={(e) => updateRoleField(key, 'model', e.target.value)}
                          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm disabled:opacity-50"
                        >
                          <option value="">Default (Provider default)</option>
                          {models.map((m) => (
                            <option key={m} value={m}>{shortClaudeModelName(m)}</option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label htmlFor={`role-${key}-effort`} className="text-xs text-port-text-muted mb-1 block">Reasoning Effort</label>
                        <select
                          id={`role-${key}-effort`}
                          aria-label={`${label} Reasoning Effort`}
                          value={roleData.effort || ''}
                          onChange={(e) => updateRoleField(key, 'effort', e.target.value)}
                          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-port-text text-sm"
                        >
                          <option value="">Default (Inherit / Task)</option>
                          {GENERAL_EFFORTS.map((eff) => (
                            <option key={eff} value={eff}>{eff}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="flex justify-end gap-3 pt-4 border-t border-port-border">
            <button
              onClick={handleCancelEdit}
              disabled={saving}
              className="px-4 py-2 bg-port-border hover:bg-port-border/80 text-port-text rounded-lg text-sm transition-colors"
            >
              Cancel
            </button>
            <button
              onClick={handleSave}
              disabled={saving}
              className="port-btn port-btn-primary gap-2"
            >
              <Check size={16} />
              {saving ? 'Saving…' : 'Save Profile'}
            </button>
          </div>
        </div>
      ) : null}

      {loading && !profilesLoaded ? (
        <div className="p-8 text-center text-port-text-muted">Loading orchestration profiles…</div>
      ) : !profilesLoaded || (profileError && profiles.length === 0) || (editingProfile && profiles.length === 0) ? null : profiles.length === 0 ? (
        <div className="bg-port-card border border-port-border rounded-xl p-8 text-center space-y-3">
          <p className="text-port-text-muted">No orchestration profiles configured.</p>
          <button
            onClick={handleStartCreate}
            className="port-btn port-btn-primary"
          >
            Create your first profile
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {profiles.map((p) => {
            const isDeleting = deletingId === p.id;
            return (
              <div
                key={p.id}
                className="bg-port-card border border-port-border rounded-xl p-5 space-y-4 hover:border-port-border/80 transition-colors"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-semibold text-port-text text-base">{p.name}</span>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-port-border text-port-text/85 font-mono">
                        {p.id}
                      </span>
                      {p.isBuiltin && (
                        <span className="text-xs px-2 py-0.5 rounded-full bg-port-accent/20 text-port-accent border border-port-accent/30 flex items-center gap-1">
                          <Shield size={10} /> Built-in
                        </span>
                      )}
                    </div>
                    {p.description && (
                      <p className="text-sm text-port-text-muted">{p.description}</p>
                    )}
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-auto">
                    <button
                      onClick={() => handleStartEdit(p)}
                      className="p-2 hover:bg-port-border rounded-lg text-port-text/85 hover:text-port-text transition-colors min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
                      title="Edit profile"
                      aria-label={`Edit profile ${p.name}`}
                    >
                      <Edit2 size={16} />
                    </button>
                    {!p.isBuiltin && (deleteConfirm.isConfirming(p.id) || isDeleting ? (
                      <ConfirmButtonPair
                        prompt="Delete?"
                        onConfirm={() => deleteConfirm.confirmDelete(() => handleDelete(p.id, p.name))}
                        onCancel={deleteConfirm.cancelDelete}
                        busy={isDeleting}
                        busyText="Deleting"
                        ariaLabel={`Confirm deleting profile ${p.name}`}
                        largeTouchTargets
                      />
                    ) : (
                      <button
                        onClick={() => deleteConfirm.requestDelete(p.id)}
                        disabled={isDeleting}
                        className="p-2 hover:bg-port-error/20 text-port-text-muted hover:text-port-error rounded-lg transition-colors disabled:opacity-50 min-h-[44px] min-w-[44px] inline-flex items-center justify-center"
                        title="Delete profile"
                        aria-label={`Delete profile ${p.name}`}
                      >
                        <Trash2 size={16} />
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-port-border/50 text-sm">
                  {ROLES.map(({ key, label }) => {
                    const r = p.profile?.[key];
                    const prov = r?.provider ? (providers.find((x) => x.id === r.provider)?.name || r.provider) : 'Default';
                    const mod = r?.model || 'Default';
                    const eff = r?.effort || 'Default';

                    return (
                      <div key={key} className="bg-port-bg/40 rounded-lg p-3 space-y-1.5 border border-port-border/40">
                        <div className="text-xs font-semibold text-port-accent uppercase tracking-wider">
                          {label}
                        </div>
                        <div className="text-xs text-port-text/85">
                          <span className="text-port-text-muted">Provider: </span>
                          <span className="font-medium text-port-text">{prov}</span>
                        </div>
                        <div className="text-xs text-port-text/85 truncate">
                          <span className="text-port-text-muted">Model: </span>
                          <span className="font-medium text-port-text">{mod}</span>
                        </div>
                        <div className="text-xs text-port-text/85">
                          <span className="text-port-text-muted">Effort: </span>
                          <span className="font-medium text-port-text">{eff}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

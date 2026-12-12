import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useCallback, useEffect, useState } from 'react';
import useSettingsForm from '../../hooks/useSettingsForm';
import { Save, Loader2 } from '../icons';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import { getSettings, updateSettings } from '../../services/apiSystem.js';

const BIO_LIMIT = 2000;

// Sharing display name + bio: the one form for the source attribution stamped on outgoing shares.
// Owns load, dirty state and save so the Sharing page and the Settings tab cannot drift apart.
// Save is silent at the API layer; this form owns its error toast and a single 'Saved' toast.
const PROFILE_INITIAL = { sharingDisplayName: '', sharingBio: '' };

const toError = (err) => (err instanceof Error ? err : new Error('Request failed'));

export default function SharingProfileForm() {
  const { values, isDirty, set, load, markSaved } = useSettingsForm(PROFILE_INITIAL);
  const [state, setState] = useState('loading');
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(() => {
    setState('loading');
    return getSettings({ silent: true })
      .then((settings) => {
        load({
          sharingDisplayName: settings?.sharingDisplayName || '',
          sharingBio: settings?.sharingBio || '',
        });
        setState('ready');
      })
      .catch((err) => {
        setLoadError(toError(err));
        setState('error');
      });
  }, [load]);

  useEffect(() => { loadSettings(); }, [loadSettings]);

  const ready = state === 'ready';

  const handleSave = async () => {
    const snapshot = values;
    const submitted = { sharingDisplayName: snapshot.sharingDisplayName.trim(), sharingBio: snapshot.sharingBio.trim() };
    setSaving(true);
    const merged = await updateSettings(submitted, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to save');
      return null;
    });
    setSaving(false);
    if (!merged) return;
    // Fields still equal to the snapshot adopt the trimmed values; edits made mid-save stay dirty.
    markSaved(submitted, snapshot);
    toast.success('Saved');
  };

  return (
    <div className="space-y-3">
      {state === 'error' && (
        <ListLoadError what="your display name" error={loadError} onRetry={loadSettings} className="mb-3" />
      )}
      <div>
        <label htmlFor="sharing-display-name" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Display name</label>
        <input
          id="sharing-display-name"
          type="text"
          value={values.sharingDisplayName}
          onChange={(e) => set('sharingDisplayName', e.target.value)}
          disabled={!ready}
          placeholder="Display name (e.g. atomantic)"
          maxLength={120}
          className="w-full sm:max-w-md px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm"
        />
      </div>
      <div>
        <label htmlFor="sharing-bio" className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Bio (optional)</label>
        <LimitedTextarea
          id="sharing-bio"
          value={values.sharingBio}
          onChange={(e) => set('sharingBio', e.target.value)}
          disabled={!ready}
          placeholder="Optional bio / contact note (visible to recipients)"
          limit={BIO_LIMIT}
          rows={3}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white text-sm resize-y"
        />
      </div>
      <button
        type="button"
        onClick={handleSave}
        disabled={!ready || !isDirty || saving || isTextOverLimit(values.sharingBio, BIO_LIMIT)}
        className="inline-flex items-center justify-center gap-2 min-h-[40px] px-4 py-2 bg-port-accent/20 hover:bg-port-accent/30 text-port-accent rounded-lg text-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
      >
        {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
        {saving ? 'Saving...' : 'Save'}
      </button>
    </div>
  );
}

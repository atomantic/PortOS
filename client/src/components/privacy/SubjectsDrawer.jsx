import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useState, useEffect } from 'react';
import { Plus, Pencil, Trash2, ShieldCheck, ShieldOff, ChevronDown, ChevronRight } from '../icons';
import Drawer from '../Drawer';
import FormField from '../ui/FormField';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import Pill from '../ui/Pill';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import {
  createPrivacySubject,
  updatePrivacySubject,
  deletePrivacySubject,
  getPrivacySubjectConsents,
  grantPrivacySubjectConsent,
  revokePrivacySubjectConsent,
} from '../../services/apiPrivacy.js';
import toast from '../ui/Toast';
import { formatDateShort } from '../../lib/formatters';
import {
  SUBJECT_RELATIONSHIPS, CONSENT_METHODS, CONSENT_SCOPES, BROKER_CONSENT_PURPOSES,
  INPUT_CLS, labelFor,
} from './constants';

const NOTE_LIMIT = 2000;

// `self` is excluded — you are always your own subject and consent is implied.
const ADDABLE_RELATIONSHIPS = SUBJECT_RELATIONSHIPS.filter((r) => r.id !== 'self');

const EMPTY = { displayName: '', relationship: 'partner', consentMethod: 'verbal', consentNote: '' };

// Consent audit trail for one subject — loaded lazily on expand so opening the
// drawer costs one request, not one per household member. `version` changes
// after a grant/revoke so an open trail refetches instead of going stale.
function ConsentTrail({ subjectId, version }) {
  // null = not fetched · [] = fetched-and-empty · 'error' = fetch failed. A
  // failed read must NOT collapse into the empty case: "no consent on record"
  // is an assertion about the engine's state, and saying it because a request
  // failed would be a lie the user acts on.
  const [consents, setConsents] = useState(null);
  const [open, setOpen] = useState(false);

  useEffect(() => { setConsents(null); }, [version]);

  useEffect(() => {
    if (!open || consents !== null) return undefined;
    let active = true;
    getPrivacySubjectConsents(subjectId, { silent: true })
      .then((rows) => { if (active) setConsents(rows || []); })
      .catch(() => { if (active) setConsents('error'); });
    return () => { active = false; };
  }, [open, consents, subjectId]);

  // Collapsing clears a failed read so re-expanding retries. Without this the
  // 'error' value is never null again, the fetch effect early-returns forever,
  // and the row is stuck on the failure message for the drawer's lifetime.
  const toggle = () => setOpen((o) => {
    if (o && consents === 'error') setConsents(null);
    return !o;
  });

  return (
    <div className="mt-2">
      <button
        type="button"
        aria-expanded={Boolean(open)}
        onClick={toggle}
        className="inline-flex items-center gap-1 text-[11px] text-gray-500 hover:text-gray-300"
      >
        {open ? <ChevronDown aria-hidden="true" size={12} /> : <ChevronRight aria-hidden="true" size={12} />} Consent record
      </button>
      {open && (
        consents === null ? (
          <div className="text-[11px] text-gray-600 mt-1">Loading…</div>
        ) : consents === 'error' ? (
          <div className="text-[11px] text-gray-500 mt-1">Couldn&rsquo;t load the consent record.</div>
        ) : consents.length === 0 ? (
          <div className="text-[11px] text-port-warning mt-1">
            No consent on record — scans and opt-outs are refused for this person.
          </div>
        ) : (
          <ul className="mt-1 space-y-1">
            {consents.map((c) => (
              <li key={c.id} className="text-[11px] text-gray-500">
                <span className="text-gray-300">{labelFor(CONSENT_METHODS, c.method)}</span>
                {' · '}{labelFor(CONSENT_SCOPES, c.scope)}
                {c.grantedAt ? ` · granted ${formatDateShort(c.grantedAt)}` : ''}
                {c.revokedAt ? <span className="text-port-warning">{` · revoked ${formatDateShort(c.revokedAt)}`}</span> : null}
                {c.note ? <span className="italic"> — {c.note}</span> : null}
              </li>
            ))}
          </ul>
        )
      )}
    </div>
  );
}

// One broker purpose's grant state for one subject. Granting WIDENS disclosure,
// so it goes through an inline confirm that names what is sent and records how
// consent was captured; revoking narrows it and runs immediately. The server
// gate is authoritative — this only drives the grant/revoke endpoints.
function BrokerPurposeRow({ subject, purpose, granted, onChanged }) {
  const [confirming, setConfirming] = useState(false);
  const [method, setMethod] = useState(subject.isSelf ? 'self' : 'verbal');

  const [grant, granting] = useAsyncAction(async () => {
    const row = await grantPrivacySubjectConsent(subject.id, { scope: purpose.id, method }, { silent: true });
    if (row) {
      toast.success(`${purpose.label} granted for ${subject.displayName}`);
      setConfirming(false);
      onChanged(purpose.id, true);
    }
    return row;
  }, { errorMessage: `Failed to grant ${purpose.label.toLowerCase()}` });

  const [revoke, revoking] = useAsyncAction(async () => {
    const result = await revokePrivacySubjectConsent(subject.id, purpose.id, { silent: true });
    if (result) {
      toast.success(`${purpose.label} revoked for ${subject.displayName}`);
      onChanged(purpose.id, false);
    }
    return result;
  }, { errorMessage: `Failed to revoke ${purpose.label.toLowerCase()}` });

  return (
    <div className="py-2 border-t border-port-border/60 first:border-t-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-gray-200">{purpose.label}</span>
          {granted
            ? <Pill size="xs" tone="success" icon={ShieldCheck}>Granted</Pill>
            : <Pill size="xs" icon={ShieldOff}>Not granted</Pill>}
        </div>
        {granted ? (
          <button
            onClick={() => revoke()}
            disabled={revoking}
            aria-label={`Revoke ${purpose.label.toLowerCase()} for ${subject.displayName}`}
            className="px-2.5 py-1 text-xs rounded border border-port-border text-gray-300 hover:text-white hover:bg-port-border/40 disabled:opacity-50"
          >
            {revoking ? 'Revoking…' : 'Revoke'}
          </button>
        ) : !confirming && (
          <button
            onClick={() => setConfirming(true)}
            aria-label={`Grant ${purpose.label.toLowerCase()} for ${subject.displayName}`}
            className="px-2.5 py-1 text-xs rounded border border-port-border text-gray-300 hover:text-white hover:bg-port-border/40"
          >
            Grant…
          </button>
        )}
      </div>
      <p className="mt-1 text-[11px] text-gray-500">{purpose.disclosure}</p>
      {confirming && !granted && (
        <div className="mt-2 space-y-2">
          <FormField label="Consent captured via" labelClassName="block text-[11px] text-gray-400 mb-1">
            <select value={method} onChange={(e) => setMethod(e.target.value)} className={INPUT_CLS}>
              {CONSENT_METHODS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </FormField>
          <InlineConfirmRow
            tone="warning"
            confirmText={granting ? 'Granting…' : 'Grant'}
            question={`Allow ${purpose.label.toLowerCase()} for ${subject.displayName}? This sends their data to external data brokers.`}
            onConfirm={() => { if (!granting) grant(); }}
            onCancel={() => setConfirming(false)}
          />
        </div>
      )}
    </div>
  );
}

// Manage the household: who the Privacy Center tracks, on what consent.
// Consent is captured at creation because the engine refuses to scan or submit
// opt-outs for a subject with no consent row — the form cannot create a subject
// that the rest of the feature would then silently refuse to act on.
export default function SubjectsDrawer({ open, subjects, onClose, onCreated, onUpdated, onDeleted, onConsentChanged }) {
  const [form, setForm] = useState(EMPTY);
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState({ displayName: '', relationship: 'partner' });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  useEffect(() => {
    if (open) {
      setForm(EMPTY);
      setAdding(false);
      setEditingId(null);
      cancelDelete();
    }
  }, [open, cancelDelete]);

  const set = (k, v) => setForm((prev) => ({ ...prev, [k]: v }));
  const startEdit = (subject) => {
    cancelDelete();
    setEditingId(subject.id);
    setEditForm({
      displayName: subject.displayName ?? '',
      relationship: subject.relationship ?? 'other',
    });
  };

  const [saveEdit, savingEdit] = useAsyncAction(async (subject) => {
    const displayName = editForm.displayName.trim();
    if (!displayName) { toast.error('Name is required'); return null; }
    const patch = subject.isSelf
      ? { displayName }
      : { displayName, relationship: editForm.relationship };
    const updated = await updatePrivacySubject(subject.id, patch, { silent: true });
    if (updated) {
      toast.success(`${updated.displayName} updated`);
      setEditingId((prev) => (prev === subject.id ? null : prev));
      onUpdated?.(updated);
    }
    return updated;
  }, { errorMessage: 'Failed to update household member' });

  const [save, saving] = useAsyncAction(async () => {
    if (!form.displayName.trim()) { toast.error('Name is required'); return null; }
    const created = await createPrivacySubject({
      displayName: form.displayName.trim(),
      relationship: form.relationship,
      consentMethod: form.consentMethod,
      ...(form.consentNote.trim() ? { consentNote: form.consentNote.trim() } : {}),
    }, { silent: true });
    if (created) {
      toast.success(`${created.displayName} added to the household`);
      setForm(EMPTY);
      setAdding(false);
      onCreated(created);
    }
    return created;
  }, { errorMessage: 'Failed to add household member' });

  const handleDelete = async (subject) => {
    const ok = await deletePrivacySubject(subject.id).catch(() => null);
    if (ok) {
      toast.success(`${subject.displayName} removed`);
      onDeleted(subject.id);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="Household"
      subtitle="Everyone whose PII this install tracks"
      size="md"
      closeOnEsc={false}
      closeOnBackdrop={false}
    >
      <div className="space-y-4">
        <p className="text-xs text-gray-500">
          Each person is scoped separately — their vault records, organizations, changes, and broker
          cases never mix. Vault consent is local-only: broker scans and opt-out requests each need
          their own grant, can be revoked at any time without removing the person, and are refused
          — including on the automatic schedule — for anyone without an active grant.
        </p>

        <div className="space-y-2">
          {subjects.map((s) => (
            <div key={s.id} className="bg-port-card border border-port-border rounded-lg p-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-medium text-white truncate">{s.displayName}</span>
                    <Pill size="xs">{labelFor(SUBJECT_RELATIONSHIPS, s.relationship)}</Pill>
                    {(s.activeScopes ?? []).includes('pii_vault') && (
                      <Pill size="xs" tone="success" icon={ShieldCheck}>Vault consent</Pill>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] text-gray-500">
                    {s.recordCount ?? 0} vault record{s.recordCount === 1 ? '' : 's'}
                  </div>
                  <div className="mt-2">
                    {BROKER_CONSENT_PURPOSES.map((purpose) => (
                      <BrokerPurposeRow
                        key={purpose.id}
                        subject={s}
                        purpose={purpose}
                        granted={(s.activeScopes ?? []).includes(purpose.id)}
                        onChanged={(scope, granted) => onConsentChanged?.(s.id, scope, granted)}
                      />
                    ))}
                  </div>
                  <ConsentTrail subjectId={s.id} version={(s.activeScopes ?? []).join(',')} />
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => (editingId === s.id ? setEditingId(null) : startEdit(s))}
                    disabled={savingEdit}
                    title={`Edit ${s.displayName}`}
                    aria-label={`Edit ${s.displayName}`}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded text-gray-400 hover:text-white hover:bg-port-border/50 disabled:opacity-40"
                  >
                    <Pencil size={16} />
                  </button>
                  {!s.isSelf && (
                    <button
                      type="button"
                      onClick={() => { setEditingId(null); requestDelete(s.id); }}
                      title={`Remove ${s.displayName}`}
                      aria-label={`Remove ${s.displayName}`}
                      className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 rounded text-gray-400 hover:text-port-error hover:bg-port-border/50"
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              </div>
              {editingId === s.id && (
                <form
                  className="mt-3 pt-3 border-t border-port-border space-y-3"
                  onSubmit={(e) => { e.preventDefault(); saveEdit(s); }}
                >
                  <div className={s.isSelf ? '' : 'grid grid-cols-1 sm:grid-cols-2 gap-3'}>
                    <FormField label="Name" htmlFor={`edit-subject-name-${s.id}`}>
                      <input
                        id={`edit-subject-name-${s.id}`}
                        type="text"
                        value={editForm.displayName}
                        onChange={(e) => setEditForm((prev) => ({ ...prev, displayName: e.target.value }))}
                        className={INPUT_CLS}
                        maxLength={200}
                      />
                    </FormField>
                    {!s.isSelf && (
                      <FormField label="Relationship" htmlFor={`edit-subject-rel-${s.id}`}>
                        <select
                          id={`edit-subject-rel-${s.id}`}
                          value={editForm.relationship}
                          onChange={(e) => setEditForm((prev) => ({ ...prev, relationship: e.target.value }))}
                          className={INPUT_CLS}
                        >
                          {ADDABLE_RELATIONSHIPS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                        </select>
                      </FormField>
                    )}
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="px-3 py-1.5 text-xs rounded border border-port-border text-gray-300 hover:text-white"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={savingEdit}
                      className="px-3 py-1.5 text-xs rounded bg-port-accent text-white hover:bg-port-accent/80 disabled:opacity-50"
                    >
                      {savingEdit ? 'Saving…' : 'Save'}
                    </button>
                  </div>
                </form>
              )}
              {isConfirming(s.id) && (
                <InlineConfirmRow
                  className="mt-3"
                  confirmText="Remove"
                  question={`Remove ${s.displayName}? Their vault records, organizations, changes, and broker cases are deleted too. This can't be undone.`}
                  onConfirm={() => confirmDelete(() => handleDelete(s))}
                  onCancel={cancelDelete}
                />
              )}
            </div>
          ))}
        </div>

        {adding ? (
          <form
            className="space-y-3 border border-port-border rounded-lg p-3"
            onSubmit={(e) => { e.preventDefault(); if (!isTextOverLimit(form.consentNote, NOTE_LIMIT)) save(); }}
          >
            <FormField label="Name">
              <input
                type="text"
                value={form.displayName}
                onChange={(e) => set('displayName', e.target.value)}
                placeholder="e.g. Alex"
                className={INPUT_CLS}
                maxLength={200}
              />
            </FormField>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <FormField label="Relationship">
                <select value={form.relationship} onChange={(e) => set('relationship', e.target.value)} className={INPUT_CLS}>
                  {ADDABLE_RELATIONSHIPS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
                </select>
              </FormField>
              <FormField label="Consent captured via" hint="Required — the engine refuses to act without it.">
                <select value={form.consentMethod} onChange={(e) => set('consentMethod', e.target.value)} className={INPUT_CLS}>
                  {CONSENT_METHODS.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                </select>
              </FormField>
            </div>

            <FormField label="Consent note">
              <LimitedTextarea
                value={form.consentNote}
                onChange={(e) => set('consentNote', e.target.value)}
                rows={2}
                placeholder="e.g. signed form filed 2026-08-01"
                className={INPUT_CLS}
                limit={NOTE_LIMIT}
              />
            </FormField>

            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setAdding(false)} className="px-3 py-2 text-sm text-gray-400 hover:text-white">
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || isTextOverLimit(form.consentNote, NOTE_LIMIT)}
                className="px-4 py-2 text-sm rounded bg-port-accent text-white hover:bg-port-accent/80 disabled:opacity-50"
              >
                {saving ? 'Adding…' : 'Add member'}
              </button>
            </div>
          </form>
        ) : (
          <button
            onClick={() => setAdding(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-sm rounded bg-port-accent text-white hover:bg-port-accent/80"
          >
            <Plus size={16} /> Add household member
          </button>
        )}
      </div>
    </Drawer>
  );
}

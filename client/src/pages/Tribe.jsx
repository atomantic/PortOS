import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from '../lib/router/index.js';
import { Heart, Network, Orbit, Plus, Users, Clock } from '../components/icons';
import {
  getTribePeople,
  createTribePerson,
  getTribeDuplicateIdentifiers,
  updateTribePerson,
  deleteTribePerson,
  createTribeTouchpoint,
} from '../services/apiTribe.js';
import { useSocketResource } from '../hooks/useSocketResource';
import BrailleSpinner from '../components/BrailleSpinner';
import EmptyState from '../components/EmptyState';
import PageHeader from '../components/PageHeader';
import { localDateStr } from '../components/meatspace/constants';
import toast from '../components/ui/Toast';
import ListLoadError from '../components/ui/ListLoadError';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import CareQueue from '../components/tribe/CareQueue';
import CirclePanel from '../components/tribe/CirclePanel';
import ContactForm from '../components/tribe/ContactForm';
import FocusPanel from '../components/tribe/FocusPanel';
import OutreachQueue from '../components/tribe/OutreachQueue';
import TribeCircleMap from '../components/tribe/TribeCircleMap.jsx';
import TribeStatsBar from '../components/tribe/TribeStatsBar';
import { safeReadStorage, safeRemoveStorage } from '../lib/safeStorage.js';
import { RINGS, STATUS_FILTER_IDS, matchesStatusFilter, ringFor, tagsToArray, tagsToInput } from '../lib/tribe.js';
import { useSingleFlight } from '../hooks/useSingleFlight';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';

const STORAGE_KEY = 'portos-tribe-v1';
const TABS = [
  { id: 'care', label: 'Care Queue', icon: Clock },
  { id: 'circle', label: 'Circle', icon: Network },
  { id: 'map', label: 'Map', icon: Orbit },
  { id: 'focus', label: 'Focus', icon: Heart },
];
const TAB_IDS = TABS.map((tab) => tab.id);
const DEFAULT_TAB = 'care';
const DEFAULT_STATUS = 'all';

const emptyDraft = () => ({
  id: null, name: '', relationship: '', ring: 'tribe', cadenceDays: 45, lastContact: '',
  channel: '', energy: 'steady', tags: '', emails: '', phones: '', nextMove: '', notes: '',
});

const draftFields = Object.keys(emptyDraft()).filter((key) => key !== 'id');

const populateDraft = (contact) => ({
  ...emptyDraft(),
  ...contact,
  lastContact: contact.lastContact || '',
  tags: tagsToInput(contact.tags),
  emails: tagsToInput(contact.emails),
  phones: tagsToInput(contact.phones),
  cadenceDays: contact.cadenceDays || ringFor(contact.ring).cadenceDays,
});

const isEdited = ({ draft, baseline }, key) => String(draft[key] ?? '') !== String(baseline[key] ?? '');

// The form with the person as they are stored now: the fields the user edited stay, every other one takes the new value.
const withStoredPerson = (form, person) => {
  const stored = populateDraft(person);
  const edited = draftFields.filter((key) => isEdited(form, key));
  const keep = (fields) => ({ ...stored, ...Object.fromEntries(edited.map((key) => [key, fields[key]])) });
  return { draft: keep(form.draft), baseline: keep(form.baseline) };
};

const withParam = (params, key, value, defaultValue) => {
  if (value === defaultValue) params.delete(key);
  else params.set(key, value);
  return params;
};

function parseStoredContacts(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const TRIBE_EVENTS = ['tribe:changed'];
const EMPTY_CONTACTS = [];

export default function Tribe() {
  const [form, setForm] = useState(() => ({ draft: emptyDraft(), baseline: emptyDraft() }));
  const { draft, baseline } = form;
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const isDraftDirty = draftFields.some((key) => isEdited(form, key));
  const routeGuard = useUnsavedChangesGuard(isDraftDirty);
  const [searchParams, setSearchParams] = useSearchParams();
  const query = searchParams.get('q') || '';
  const rawRing = searchParams.get('ring');
  const ringFilter = RINGS.some((ring) => ring.id === rawRing) ? rawRing : 'all';
  const setQuery = (next) => setSearchParams((prev) => withParam(new URLSearchParams(prev), 'q', next, ''), { replace: true });
  const setRingFilter = (next) => setSearchParams((prev) => withParam(new URLSearchParams(prev), 'ring', next, 'all'), { replace: true });
  const rawTab = searchParams.get('tab');
  const activeTab = TAB_IDS.includes(rawTab) ? rawTab : DEFAULT_TAB;
  const setActiveTab = (next) => {
    setSearchParams((prev) => {
      const prevRaw = prev.get('tab');
      const prevTab = TAB_IDS.includes(prevRaw) ? prevRaw : DEFAULT_TAB;
      const resolved = typeof next === 'function' ? next(prevTab) : next;
      return withParam(new URLSearchParams(prev), 'tab', resolved, DEFAULT_TAB);
    }, { replace: true });
  };
  const rawStatus = searchParams.get('status');
  const statusFilter = STATUS_FILTER_IDS.includes(rawStatus) ? rawStatus : DEFAULT_STATUS;
  const setStatusFilter = (next) => {
    setSearchParams((prev) => withParam(new URLSearchParams(prev), 'status', next, DEFAULT_STATUS), { replace: true });
  };
  const focusStatus = (next) => {
    const resolved = statusFilter === next ? DEFAULT_STATUS : next;
    setSearchParams((prev) => {
      const params = withParam(new URLSearchParams(prev), 'status', resolved, DEFAULT_STATUS);
      return resolved === DEFAULT_STATUS ? params : withParam(params, 'tab', 'care', DEFAULT_TAB);
    }, { replace: true });
  };

  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [duplicatesDismissed, setDuplicatesDismissed] = useState(false);
  const nameInputRef = useRef(null);
  const formRef = useRef(null);
  const personParam = searchParams.get('person');
  const appliedPersonRef = useRef(null);
  const pendingScrollPersonRef = useRef(null);
  const cardRefs = useRef({});
  const selectedId = draft.id;

  const resetDraft = (next) => {
    setForm({ draft: next, baseline: next });
    setPendingSwitch(null);
  };

  const applyContact = (contact, { tab, scroll } = {}) => {
    resetDraft(populateDraft(contact));
    appliedPersonRef.current = contact.id;
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.set('person', contact.id);
      return tab ? withParam(params, 'tab', tab, DEFAULT_TAB) : params;
    }, { replace: true });
    if (scroll) pendingScrollPersonRef.current = contact.id;
  };

  const selectContact = (contact, options) => {
    if (isDraftDirty && contact.id === draft.id) {
      if (options?.tab) setActiveTab(options.tab);
      return;
    }
    if (isDraftDirty) setPendingSwitch({ contact, options });
    else applyContact(contact, options);
  };

  const readContacts = async ({ signal }) => {
    const result = await getTribePeople({ silent: true });
    if (signal.aborted) return EMPTY_CONTACTS;
    let people = result?.people || [];
    const legacy = parseStoredContacts(safeReadStorage(STORAGE_KEY));
    if (result !== null && people.length === 0 && legacy.length > 0) {
      const imported = [];
      for (const contact of legacy) {
        const created = await createTribePerson({
          name: contact.name || 'Unnamed person', relationship: contact.relationship || '',
          ring: contact.ring || 'tribe', cadenceDays: Math.max(1, Number(contact.cadenceDays) || ringFor(contact.ring).cadenceDays),
          lastContact: contact.lastContact || null, channel: contact.channel || '', energy: contact.energy || 'steady',
          tags: tagsToArray(contact.tags), nextMove: contact.nextMove || '', notes: contact.notes || '',
        }).catch(() => null);
        if (created) imported.push(created);
      }
      if (imported.length > 0) {
        people = imported;
        safeRemoveStorage(STORAGE_KEY);
        toast.success(`Imported ${imported.length} Tribe relationship${imported.length === 1 ? '' : 's'} into Postgres`);
      }
    }
    return people;
  };

  const { data, loading, error, refetch: retryLoad, updateData } = useSocketResource(readContacts, { events: TRIBE_EVENTS });
  const contacts = data || EMPTY_CONTACTS;
  const setContacts = (update) => updateData(current => update(current || EMPTY_CONTACTS));
  const loadError = data === null ? error : null;
  useEffect(() => {
    if (data && error) toast.error(error.message || 'Failed to refresh Tribe');
  }, [data, error]);
  const { data: duplicates, error: duplicatesError, refetch: retryDuplicates } = useSocketResource(
    () => getTribeDuplicateIdentifiers({ silent: true }),
    { events: TRIBE_EVENTS }
  );

  const applyNewRelationship = () => {
    appliedPersonRef.current = null;
    setSearchParams((prev) => {
      const prevRaw = prev.get('tab');
      const prevTab = TAB_IDS.includes(prevRaw) ? prevRaw : DEFAULT_TAB;
      const nextTab = prevTab === 'focus' || prevTab === 'map' ? 'circle' : prevTab;
      const params = withParam(new URLSearchParams(prev), 'tab', nextTab, DEFAULT_TAB);
      params.delete('person');
      return params;
    }, { replace: true });
    resetDraft(emptyDraft());
    requestAnimationFrame(() => {
      formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      nameInputRef.current?.focus();
    });
  };

  const startNewRelationship = () => {
    if (isDraftDirty) setPendingSwitch({ contact: null });
    else applyNewRelationship();
  };

  const filteredContacts = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return contacts.filter((contact) => {
      if (ringFilter !== 'all' && contact.ring !== ringFilter) return false;
      if (!matchesStatusFilter(contact, statusFilter)) return false;
      if (!normalized) return true;
      return [contact.name, contact.relationship, contact.channel, tagsToArray(contact.tags).join(' '), contact.nextMove, contact.notes]
        .join(' ').toLowerCase().includes(normalized);
    });
  }, [contacts, query, ringFilter, statusFilter]);

  // The open person can change elsewhere: on another device, by an import from Contacts, by a logged touchpoint.
  useEffect(() => {
    setForm((current) => {
      const person = current.draft.id && contacts.find((contact) => contact.id === current.draft.id);
      return person ? withStoredPerson(current, person) : current;
    });
  }, [contacts]);

  // A click can change the selection before this render's effect runs; the URL it
  // closed over is then older than the editor and must not be applied back.
  const renderedPersonId = appliedPersonRef.current;
  useEffect(() => {
    if (appliedPersonRef.current !== renderedPersonId) return;
    if (appliedPersonRef.current === personParam || loading) return;
    const target = personParam ? contacts.find((contact) => contact.id === personParam) : null;
    if (personParam && !target) {
      appliedPersonRef.current = personParam;
      return;
    }
    if (isDraftDirty) return;
    if (target) applyContact(target, { tab: 'circle', scroll: true });
    else {
      appliedPersonRef.current = null;
      resetDraft(emptyDraft());
    }
  }, [personParam, contacts, loading, isDraftDirty]);

  // Same-path Back/Forward can change the person without remounting Tribe.
  // Keep the loaded editor until the user resolves that selection change.
  const externalTarget = personParam ? contacts.find((contact) => contact.id === personParam) : null;
  const externalSwitch = isDraftDirty && personParam !== appliedPersonRef.current && (!personParam || externalTarget)
    ? { contact: externalTarget, options: { tab: 'circle', scroll: true } }
    : null;
  const switchRequest = pendingSwitch || externalSwitch;

  const cancelSwitch = () => {
    setPendingSwitch(null);
    if (personParam !== appliedPersonRef.current) {
      setSearchParams((prev) => {
        const params = new URLSearchParams(prev);
        if (appliedPersonRef.current) params.set('person', appliedPersonRef.current);
        else params.delete('person');
        return params;
      }, { replace: true });
    }
  };

  const discardAndSwitch = () => {
    if (switchRequest.contact) applyContact(switchRequest.contact, switchRequest.options);
    else applyNewRelationship();
  };

  useEffect(() => {
    if (!pendingScrollPersonRef.current || activeTab !== 'circle') return;
    const id = pendingScrollPersonRef.current;
    const frame = requestAnimationFrame(() => {
      cardRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      pendingScrollPersonRef.current = null;
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTab, filteredContacts]);

  const saveDraft = async () => {
    const name = draft.name.trim();
    if (!name) return;
    const payload = {
      name, relationship: draft.relationship.trim(),
      ring: draft.ring, cadenceDays: Math.max(1, Number(draft.cadenceDays) || ringFor(draft.ring).cadenceDays),
      channel: draft.channel.trim(), energy: draft.energy, tags: tagsToArray(draft.tags),
      emails: tagsToArray(draft.emails), phones: tagsToArray(draft.phones),
      nextMove: draft.nextMove.trim(), notes: draft.notes.trim(), lastContact: draft.lastContact || null,
    };
    // The other fields show the person as they were loaded, which can be old by now.
    const edits = Object.fromEntries(Object.entries(payload).filter(([key]) => isEdited(form, key)));
    setSaving(true);
    const resolved = await (draft.id ? updateTribePerson(draft.id, edits, { silent: true }) : createTribePerson(payload, { silent: true }))
      .catch((err) => { toast.error(err.message || 'Failed to save relationship'); return null; });
    setSaving(false);
    if (!resolved) return;
    setContacts((current) => current.some((c) => c.id === resolved.id) ? current.map((c) => (c.id === resolved.id ? resolved : c)) : [resolved, ...current]);
    setPendingSwitch(null);
    // What was typed into the form of a stored person while the save ran is still unsaved.
    setForm((current) => (draft.id
      ? withStoredPerson({ ...current, baseline: draft }, resolved)
      : { draft: emptyDraft(), baseline: emptyDraft() }));
  };

  const deleteDraft = async () => {
    const id = draft.id;
    if (!id) return;
    setDeleting(true);
    const result = await deleteTribePerson(id, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to delete relationship');
      return null;
    });
    setDeleting(false);
    if (!result?.success) return;
    setContacts((current) => current.filter((contact) => contact.id !== id));
    appliedPersonRef.current = null;
    resetDraft(emptyDraft());
    setSearchParams((prev) => {
      const params = new URLSearchParams(prev);
      params.delete('person');
      return params;
    }, { replace: true });
  };

  // A touchpoint write answers with the person it changed.
  const applyPerson = (person) => setContacts((current) => current.map((contact) => (contact.id === person.id ? person : contact)));

  const logTouch = useSingleFlight(async (id) => {
    const now = new Date();
    const date = localDateStr(now);
    const result = await createTribeTouchpoint(id, {
      happenedAt: now.toISOString(), localDate: date,
      channel: contacts.find((contact) => contact.id === id)?.channel || '',
      summary: 'Manual touchpoint', source: 'user',
    }, { silent: true }).catch((err) => { toast.error(err.message || 'Failed to log touchpoint'); return null; });
    if (result?.person) applyPerson(result.person);
  }, (id) => id);

  const clearFilters = () => setSearchParams((prev) => {
    const params = new URLSearchParams(prev);
    for (const key of ['q', 'ring', 'status']) params.delete(key);
    return params;
  }, { replace: true });
  const switchConfirm = switchRequest && !routeGuard.blocked && (
    <InlineConfirmRow
      question="Discard unsaved relationship changes?"
      confirmText="Discard"
      tone="warning"
      className="mb-3"
      autoFocus
      confirmDisabled={saving || deleting}
      onConfirm={discardAndSwitch}
      onCancel={cancelSwitch}
    />
  );
  const formProps = { draft, onChange: (next) => setForm((current) => ({ ...current, draft: next })), onSave: saveDraft, onDelete: deleteDraft, onNew: startNewRelationship, isExisting: Boolean(draft.id), saving, deleting, nameInputRef, formRef };

  return (
    <div className="flex h-full flex-col">
      <PageHeader icon={Users} title="Tribe" subtitle="Relationships, rings, cadence, and care." actions={
        <button type="button" onClick={startNewRelationship} className="inline-flex items-center gap-2 rounded border border-port-border px-3 py-2 text-sm text-gray-300 hover:bg-port-border/40 hover:text-white">
          <Plus size={15} aria-hidden="true" />
          Add
        </button>
      } />
      <UnsavedChangesConfirm
        guard={routeGuard}
        question="Discard unsaved relationship changes?"
        label="Discard unsaved relationship changes"
        cancelText="Cancel"
        when={!saving}
        onDiscard={() => { resetDraft(baseline); routeGuard.proceed(); }}
      />
      {(activeTab === 'map' || activeTab === 'focus') && switchConfirm}
      <TabPills tabs={TABS} activeTab={activeTab} onChange={setActiveTab} ariaLabel="Tribe sections" controlsIdPrefix="tribe-panel" />
      <TabPanel prefix="tribe-panel" tabId={activeTab} className="flex-1 overflow-auto p-4">
        <div className="mx-auto grid max-w-7xl gap-4">
          {loading ? (
            <div className="flex min-h-[220px] items-center justify-center"><BrailleSpinner text="Loading Tribe" /></div>
          ) : loadError ? (
            <ListLoadError what="Tribe" error={loadError} onRetry={retryLoad} />
          ) : (
            <>
              <TribeStatsBar
                contacts={contacts}
                statusFilter={statusFilter}
                onFocusStatus={focusStatus}
                duplicates={duplicates}
                duplicatesDismissed={duplicatesDismissed}
                onDismissDuplicates={() => setDuplicatesDismissed(true)}
              />

              {duplicatesError && !duplicates && (
                <ListLoadError what="duplicate identifiers" error={duplicatesError} onRetry={retryDuplicates} />
              )}

              {activeTab === 'circle' && (
                <CirclePanel
                  contacts={contacts}
                  filteredContacts={filteredContacts}
                  selectedId={selectedId}
                  draftId={draft.id}
                  query={query}
                  onQueryChange={setQuery}
                  ringFilter={ringFilter}
                  onRingFilterChange={setRingFilter}
                  statusFilter={statusFilter}
                  onStatusFilterChange={setStatusFilter}
                  onClearFilters={clearFilters}
                  onSelectContact={selectContact}
                  onLogTouch={logTouch}
                  onPersonChanged={applyPerson}
                  cardRefs={cardRefs}
                  formProps={formProps}
                  switchConfirm={switchConfirm}
                />
              )}

              {activeTab === 'map' && (contacts.length === 0 ? (
                <EmptyState icon={Users} title="No relationships yet" message="Add the first person in your circle, then PortOS can keep cadence, ring size, and care queue visible." />
              ) : (
                <TribeCircleMap contacts={contacts} selectedId={selectedId} onSelect={(contact) => selectContact(contact, { tab: 'circle' })} onLogTouch={logTouch} />
              ))}

              {activeTab === 'care' && (
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(330px,420px)]">
                  <div className="grid gap-4">
                    <OutreachQueue />
                    <CareQueue contacts={contacts} statusFilter={statusFilter} onStatusFilterChange={setStatusFilter} onSelect={(contact) => selectContact(contact, { tab: 'circle' })} onLogTouch={logTouch} />
                  </div>
                  <div className="min-w-0">
                    {switchConfirm}
                    <ContactForm {...formProps} />
                  </div>
                </div>
              )}

              {activeTab === 'focus' && <FocusPanel contacts={contacts} />}
            </>
          )}
        </div>
      </TabPanel>
    </div>
  );
}

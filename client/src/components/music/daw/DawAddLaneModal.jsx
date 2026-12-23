/**
 * DawAddLaneModal — add a lane to the session. "From Tracks" lays a track take
 * onto a new audio lane through the server import (which probes its length);
 * the other engines create their lane here and are edited in the drawer.
 */

import { useMemo, useState } from 'react';

import Modal from '../../ui/Modal';
import DawTrackPicker from './DawTrackPicker';
import TabPills, { TabPanel } from '../../ui/TabPills';
import InlineStatus from '../../ui/InlineStatus';

export default function DawAddLaneModal({ open, onClose, onImportTake, engines = [] }) {
  const tabs = useMemo(() => [{ id: 'tracks', label: 'From Tracks' }, ...engines.map(({ id, label }) => ({ id, label }))], [engines]);
  const [tab, setTab] = useState('tracks');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (action) => {
    setBusy(true);
    setError('');
    try {
      await action();
      onClose();
    } catch (err) {
      setError(err?.message || 'Could not add the lane');
    } finally {
      setBusy(false);
    }
  };
  const engine = engines.find((candidate) => candidate.id === tab);
  return (
    <Modal open={open} onClose={onClose} ariaLabel="Add a lane" size="lg" panelClassName="rounded-lg border border-port-border bg-port-card p-4">
      <h2 className="mb-3 text-base font-semibold text-white">Add a lane</h2>
      {tabs.length > 1 && <TabPills tabs={tabs} activeTab={tab} onChange={setTab} ariaLabel="Lane source" controlsIdPrefix="daw-add-lane" />}
      <TabPanel prefix="daw-add-lane" tabId={tabs.length > 1 ? tab : null} className="mt-3">
        {tab === 'tracks' ? <DawTrackPicker busy={busy} onImport={(take) => run(() => onImportTake(take))} />
          : engine?.render({ busy, add: (create) => run(create) })}
      </TabPanel>
      {busy && <InlineStatus as="p" iconClassName="h-3 w-3" className="mt-2 flex items-center gap-2 text-xs text-gray-400">Adding lane…</InlineStatus>}
      {error && <p role="alert" className="mt-2 text-xs text-port-error">{error}</p>}
    </Modal>
  );
}

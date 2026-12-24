/**
 * DawAddLaneModal — add a lane to the session. "From Tracks" lays a track take
 * onto a new audio lane through the server import (which probes its length);
 * the other engines create their lane here and are edited in the drawer.
 * An engine with work that closing would lose calls `onHold(reason)`: the dialog
 * and its tab then stay, and each try to leave shows the reason. `onHold('')` ends that.
 */

import { useCallback, useMemo, useState } from 'react';

import Modal from '../../ui/Modal';
import DawTrackPicker from './DawTrackPicker';
import TabPills, { TabPanel } from '../../ui/TabPills';
import InlineStatus from '../../ui/InlineStatus';

export default function DawAddLaneModal({ open, onClose, onImportTake, engines = [] }) {
  const tabs = useMemo(() => [{ id: 'tracks', label: 'From Tracks' }, ...engines.map(({ id, label }) => ({ id, label }))], [engines]);
  const [tab, setTab] = useState('tracks');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [hold, setHold] = useState('');
  const [refused, setRefused] = useState(0); // How often leaving was tried during this hold.
  const onHold = useCallback((reason) => {
    setHold(reason);
    setRefused(0);
    if (!reason) setError('');
  }, []);
  const unlessHeld = (leave) => (...args) => (hold ? setRefused((times) => times + 1) : leave(...args));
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
    <Modal open={open} onClose={unlessHeld(onClose)} ariaLabel="Add a lane" size="lg" panelClassName="rounded-lg border border-port-border bg-port-card p-4">
      <h2 className="mb-3 text-base font-semibold text-white">Add a lane</h2>
      {tabs.length > 1 && <TabPills tabs={tabs} activeTab={tab} onChange={unlessHeld(setTab)} ariaLabel="Lane source" controlsIdPrefix="daw-add-lane" />}
      <TabPanel prefix="daw-add-lane" tabId={tabs.length > 1 ? tab : null} className="mt-3">
        {tab === 'tracks' ? <DawTrackPicker busy={busy} onImport={(take) => run(() => onImportTake(take))} />
          : engine?.render({ busy, add: (create) => run(create), onHold })}
      </TabPanel>
      {busy && <InlineStatus as="p" iconClassName="h-3 w-3" className="mt-2 flex items-center gap-2 text-xs text-gray-400">Adding lane…</InlineStatus>}
      {/* The key makes each try announce it again. */}
      {refused > 0 && <p key={refused} role="alert" className="mt-2 text-xs text-port-warning">{hold}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-port-error">{error}</p>}
    </Modal>
  );
}

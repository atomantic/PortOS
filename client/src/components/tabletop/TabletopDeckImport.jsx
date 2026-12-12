/**
 * Add a whole deck to a game: a standard 52 + 2 jokers or tarot roster, or a deck designed in Decks with its art, approvals and back.
 *
 * Importing the same deck again refreshes the cards it added before (names
 * and art), so a deck can keep evolving in Decks and be pulled in again.
 * Decks are listed once, on mount; a failed read leaves the standard rosters.
 */

import { useEffect, useRef, useState } from 'react';
import useMounted from '../../hooks/useMounted';
import { Link } from '../../lib/router/index.js';
import { Library } from '../icons';
import toast from '../ui/Toast';
import { listDecks } from '../../services/apiDecks.js';
import { importTabletopDeck } from '../../services/apiTabletop.js';

const silent = { silent: true };
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';

export default function TabletopDeckImport({ game, mutate }) {
  const [decks, setDecks] = useState([]);
  const [choice, setChoice] = useState('roster:playing');
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const busyRef = useRef(false);

  useEffect(() => {
    let live = true;
    listDecks(silent).then((rows) => { if (live && Array.isArray(rows)) setDecks(rows); }, () => {});
    return () => { live = false; };
  }, []);

  const fromDeck = choice.startsWith('deck:');
  const run = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const body = fromDeck ? { deckId: choice.slice('deck:'.length), approvedOnly } : { roster: choice.slice('roster:'.length) };
    let summary = null;
    await mutate(async () => {
      const result = await importTabletopDeck(game.id, body, silent);
      summary = result;
      return result?.game;
    });
    busyRef.current = false;
    if (mounted.current) setBusy(false);
    if (summary) toast.success(`${summary.source}: ${summary.added} added${summary.updated ? `, ${summary.updated} refreshed` : ''}`);
  };

  return (
    <div className="space-y-2 border-t border-port-border pt-3">
      <h3 className="text-sm font-medium text-white">Add a deck</h3>
      <div className="flex flex-wrap gap-2">
        <label htmlFor="tabletop-deck-import" className="sr-only">Deck to add</label>
        <select id="tabletop-deck-import" value={choice} onChange={(e) => setChoice(e.target.value)} className={`${INPUT} min-w-0 flex-1`}>
          <option value="roster:playing">Standard deck: 52 cards + 2 jokers + back</option>
          <option value="roster:tarot">Tarot deck: 78 cards + back</option>
          {decks.map((d) => <option key={d.id} value={`deck:${d.id}`}>{`From Decks: ${d.name}`}</option>)}
        </select>
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50"
        >
          <Library className="h-4 w-4" aria-hidden="true" /> {busy ? 'Adding…' : 'Add deck'}
        </button>
      </div>
      {fromDeck ? (
        <label htmlFor="tabletop-deck-import-approved" className="inline-flex min-h-[44px] items-center gap-2 text-sm text-gray-300">
          <input id="tabletop-deck-import-approved" type="checkbox" checked={approvedOnly} onChange={(e) => setApprovedOnly(e.target.checked)} className="h-5 w-5" />
          Only cards approved in Decks
        </label>
      ) : null}
      <p className="text-xs text-gray-500">
        A standard roster adds the cards without art. For one coherent look, design the deck in{' '}
        <Link to="/decks" className="text-port-accent hover:underline">Decks</Link> and add it from there; adding it again refreshes the cards.
      </p>
    </div>
  );
}

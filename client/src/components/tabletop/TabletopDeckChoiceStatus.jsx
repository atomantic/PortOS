/** Shared feedback for the two tabletop pickers that can import from Decks. */
export default function TabletopDeckChoiceStatus({ loading, failed, retry }) {
  if (loading) return <p role="status" className="text-xs text-gray-400">Loading saved decks…</p>;
  if (!failed) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status" className="text-xs text-gray-300">Couldn’t load saved decks. Standard decks are still available.</p>
      <button type="button" onClick={retry} className="min-h-[44px] rounded-lg border border-port-border px-3 text-xs text-white hover:border-port-accent">
        Retry loading decks
      </button>
    </div>
  );
}

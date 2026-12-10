# X integration

The X integration is intentionally browser-only and read-only for remote data.
It collects public profile metadata, recent post metrics, and the two visible
search checks used by the Comms → X page. Drafts stay in PortOS until a human
reviews them; an approved draft can open X's compose screen for a final manual
check, but PortOS never submits the post.

Remote page content is treated as untrusted data. The closed browser readers
accept only named operations and fixed-origin URLs, bound extracted text and
metrics, and normalize the result again before persistence.

The saved-post watch (Comms → X → Likes & bookmarks) reads the signed-in
owner's own likes and bookmarks with the same closed reader (`saved`) and runs
only PortOS actions on them: the video downloader, the mood-board X post
importer and CoS tasks. See [docs/features/x-saved-posts.md](../../../docs/features/x-saved-posts.md).

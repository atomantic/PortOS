# Film bundle implementation status

The Writers Room Film page can export and import a version 1 `portos.film.bundle` ZIP. The bundle carries the work and draft versions, per-work bibles, linked Catalog records, referenced `[[TAKE ...]]` images and videos, soundtrack files, supported Catalog media, and image provenance. Import validates the archive and its references before writing, creates a work with new work and draft IDs, rewrites media references, and maps draft and bible Catalog IDs. It retains source records and media provenance on the imported work. Imported source content is never executed.

Catalog identities are resolved through the canonical-ID resolver while holding the same locks as identity merges. Existing records and their media are not overwritten. A new record receives its packaged media; a reused record keeps its current media and the imported work retains the packaged reference bytes. The UI reports changed or unverified Catalog references so they can be reviewed before rerendering. Name-only matches are refused. Repeat imports create separate works but reuse the same Catalog identities.

The current format is bounded to a 64 MiB ZIP, at most 60 MiB of referenced media, and a 4 MiB manifest. ZIP64 and larger projects are not supported. A missing referenced file or unsupported Catalog media kind refuses export. Bible entries with media or voice references are refused because their separate stores are not yet packaged. Source external project links and live-mode settings are retained as inert source metadata, not activated on the destination. The exporter does not yet inventory every work-owned collection, standalone Production film, or Music Video mode.

An interrupted or failed import can leave published media, Catalog records or Catalog links before its work is created. The UI warns about partial publication. The backup lease makes a backup wait for an active import, but does not make the multi-store operation crash-atomic; do not treat this as full-size delivery readiness.

PostgreSQL-backed disposable fixtures exercise the mounted export and import API against an empty media target and against a renamed canonical Catalog identity with an unrelated old-name collision and newer reference image. They verify retry, destination render decoding, unchanged existing Catalog rows, retained source reference media, and refusal before writes for a malformed draft and a name-only identity conflict. The Film page tests exercise the import and export controls.

Remaining work:

1. Replace the buffered ZIP reader and writer with a verified streaming archive path and bounded disk staging for realistic media sizes. Check every member, hash and reference, and refuse traversal, links, duplicate names and unsupported archive features without executing code.
2. Make the multi-store import recoverable across process interruption and ambiguous database commits. Publish complete media and record references in an order that never overwrites existing data or leaves an untracked partial result; prove cleanup and retry behavior.
3. Package and restore bible media/voice attachments, work-owned collections and other supported Film modes, preserving their source records and exact related media. Resolve external project links explicitly instead of silently activating or discarding them.
4. Extend DAW bundles to large media, MIDI, artist/album records, future session-to-bounce associations and recovery. Existing historical bounces without a session link cannot be attributed reliably.

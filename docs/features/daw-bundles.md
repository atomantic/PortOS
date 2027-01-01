# DAW project bundles

The DAW session list exports a native `portos.daw.bundle` ZIP and imports versions 1–7. Exports use version 7 for sessions with return buses or return-specific bounce records and version 6 for other sessions. The bundle includes the arrangement, source track records and their take histories, referenced audio and ingredient files, MIDI lane files, newly recorded session bounces with their mixes, stems and linked output takes, referenced artist and album records, and their local gallery portraits and covers. Linked albums include their other tracks and audio, within the 129-track limit. Missing media or a missing album track stops export. A deleted track or take does not: the exported copy drops the reference to it and keeps the audio, and the stored project is not changed. External artwork URLs are reported as unsupported dependencies. PostgreSQL import can create a missing artist or album from its packaged record or reuse an exactly matching one; conflicts and tombstones are refused. Creating an album requires all its member tracks to be in the bundle; older bundles lacking them report the external tracks. A missing track associated with an existing album is refused because restoring it would change existing membership. Artwork keeps its source filename and refuses a conflicting destination; existing artwork is never replaced. Image metadata sidecars are retained as inert session provenance and re-exported, rather than written over gallery metadata. The unsupported file backend refuses an import carrying that provenance. Imported track IDs and audio filenames can change, while take IDs and provenance are retained.

The download control streams a STORE ZIP64 archive after taking a private, bounded snapshot of the referenced media. The PostgreSQL import path streams the upload to disk, validates the archive and references, checks CRC and SHA-256 for every file, and stages media before publishing. Limits are 50 GiB per member, 100 GiB expanded, 101 GiB archive, 4 MiB manifest, and 4,096 ZIP members including the manifest; available temporary and destination space can lower those limits. For a conventional bounded ZIP instead of STORE ZIP64, an operator can call `GET /api/daw/sessions/:id/bundle` or `GET /api/writers-room/works/:id/film-bundle`; these exports are capped at 64 MiB and still contain the native manifest. ZIP64 import requires PostgreSQL and currently accepts only the repository's own uncompressed layout.

On PostgreSQL, the archive hash and local installation identity determine an import identity. Retrying an already committed archive returns the existing session; new artist, album and track records and the session commit together, without replacing a conflicting record or file. Imported music records notify the local UI without automatically subscribing them to peers. Interrupted imports can leave content-addressed media or private scratch directories; do not remove shared media solely because an import failed. The unsupported file backend does not create missing artists or albums and does not have these recovery guarantees. Imported lane code (PortOS Synth, SuperCollider, Tone.js and Strudel) remains inert text and is not executed until you trust it. Open the imported project, review the code, check the review box and choose **Trust imported source**. Trust applies to that project on this installation and starts no playback, render or bounce; the Synth lanes compile in the page straight away. Exporting a trusted project and importing it makes the new copy inert again.

The 65 MiB disposable browser fixture verifies streaming through the export and import endpoints, cancellation, failure during publication, recovery, and MIDI preservation. The version 5 fixture also passed with 4,097 MiB of sparse fictional audio over streamed HTTP, crossing the 4 GiB ZIP64 boundary. PostgreSQL fixtures verify existing artist and album reuse without overwriting, artwork conflict refusal, retained sidecar provenance, and rollback and retry when creating missing artists, self-contained albums and their tracks. `node scripts/test-bundle-crash.js daw` kills a disposable test worker after its session insert and restarts the import in a fresh worker: the database rolls back, already published media is reused, and repeated import does not duplicate records. The killed runner reports expected temporary staging leaks and removes its own test root; automatic production cleanup and ambiguous commits remain unverified. Another fixture bounces real fictional audio, verifies rollback of track and session history, and imports its mix and stems with a recreated output track. Historical bounces created before sessions recorded their origin cannot be identified reliably. Real disk exhaustion and native browser error reporting for failed downloads remain to be verified.

OpenTimelineIO is a separate editorial interchange format, not the native bundle manifest. PortOS already exports a Music Video rough cut as an OTIO package; it is useful for clips, timing and linked media in an editor, but its documented export omits several effects and project-specific state. It cannot substitute for the native DAW arrangement, source, track history, MIDI, voice or Catalog data. DAW OTIO export/import has not been implemented.

## What a bundle carries and leaves out

A project bundle is a ZIP that moves one project to another install. It is a
preview, not a full backup, so keep using [backups](../BACKUP.md) for recovery.
Import checks every file first and never replaces an existing record or file. Where a Catalog item already exists, yours
is kept and the differences are reported. Imported code stays inert until you
trust it.

| Bundle | Carries | Leaves out or refuses |
| --- | --- | --- |
| Film (Writers Room) | The work, its versions and bibles, soundtrack, takes, picked reference images and end frames from the gallery or the reference store, linked Catalog items and collections with their media | Voice recordings and models, Development files, continuity facts, shot test records and spend totals. External links arrive inactive. A missing referenced file stops the export, but a picked reference image or end frame that is already gone is left out, as is one from any other folder. Imported clips get Media History entries; the original render prompt is not carried. |
| DAW | Sessions, tracks and take histories, audio, MIDI, recorded bounces, artists and albums with local artwork | External artwork, and older bounces with no session link |
| Standalone production film | The whole workspace, soundtrack, reference and history videos, Catalog links | Dependencies the workspace does not declare. Export is refused while a job runs. |
| Music Video | Footage, code-drawn and document projects with their song, media, takes and Catalog items | See below |

Music Video export refuses a Blender film, an Eidoverse scene, a shot whose
layer is code, and a project with a render or run still in progress. It carries
audio layers, the sound bed, an uploaded vocal stem, development files, the code
behind the shots and the Publish kit's text and cover. It leaves out what the
other install can rebuild or what belongs to this one:

- draft excerpts, DCP exports, and the Publish kit's posts and built files
- a stem separated from the song, and the MIDI transcription
- finished or stopped runs, song revisions, and the production proof with its
  approval
- links to a universe, character style, Mood Board or source film

The page lists what stays behind, and the size, before the download starts. The
imported project shows the list again. The song gets a new file name there, so
some approvals and take checks ask for a new review. An older install refuses a
newer bundle until you update it.

A bundle holds your original clips unchanged, including the place a phone
recorded in them. For a bundle that goes to someone else, choose **Leave out
filming locations** in the Film or Music Video export (`?locations=omit`). The
other bundles have no such choice.

Very large transfers, a full disk and recovery from a killed process are not
fully tested. An interrupted import can leave media or scratch folders behind.
Do not delete shared media only because an import failed.

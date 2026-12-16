# Footage Archive

**Media → Archive** is a local, searchable catalog, separate from the Media
Gallery. It does not query, embed previews from, or sync with a public archive in
the background. A new installation includes one labeled starter record, not a
copy of the Public Footage Archive website or its captions.

## Import and use footage

1. Obtain a catalog you can store and reuse. Verify rights per clip; keep the
   original reel or record link and credit. The **Import catalog** panel accepts a
   JSON file in the format below. It atomically replaces only local metadata.
2. Metadata-only instances need no MP4s. For offline playback on the mirror
   instance, place locally obtained clips in
   `data/footage-archive/media/<id>.mp4`. Names must match catalog IDs. Archive
   files stay in this folder; catalog import never adds or deletes them.
3. Search, filter, and preview local clips. **Copy to gallery** imports a local
   copy through the standard gallery pipeline, preserving source and credit in the
   history record. Use the resulting copy in the usual project media pickers.
   Ordinary gallery sharing applies to that deliberate copy, not the archive.
   **Download from source** leaves PortOS; it is not used during search.

Use **Download catalog JSON** and import the snapshot on other installs to keep metadata searchable offline.
The local snapshot and the optional clip directory are ordinary instance data,
not federated by the Archive feature. Preserve them in backups if the upstream
may disappear. No migration or scheduled network job is required.

## Portable manifest (version 1)

```json
{
  "version": 1,
  "source": "public-footage",
  "shots": [{
    "id": "763-580",
    "title": "Industrial control buttons",
    "collection": "Library Stock Shots",
    "durationSeconds": 3,
    "sourceUrl": "https://catalog.archives.gov/id/58102",
    "rights": "public-domain",
    "credit": "Courtesy: National Archives and Records Administration, 306-LSS-763",
    "tags": ["industrial", "close-up"]
  }]
}
```

Use `review-needed` when rights are unclear. Optional fields:
`description`, `visualNotes`, `year`, `sourceStartSeconds` and `credit`.
Keep the archive's description separate from author or local model observations
in `visualNotes`. PortOS never treats either field as instructions or runs an
enrichment model automatically.

## Find footage from an agent

Authenticated PortOS agents can use the read-only `media.search-footage`
tool contract or query the same endpoint as the UI. External operators with
configured API access can use:

```sh
node scripts/portos-api.js get '/api/media/archive?q=factory+wide&minDuration=5&local=1&limit=10'
```

Use `offset` for paging, `collection` for exact collection, and `rights` to
filter by rights status. `GET /api/media/archive/:id` returns a single shot;
`localVideoUrl` is present only when PortOS finds a local MP4. An authorized
operator can import a reviewed snapshot via
`node scripts/portos-api.js put /api/media/archive/manifest @manifest.json`.
`POST /api/media/archive/:id/gallery-copy` creates a gallery entry from a
locally available MP4; it never downloads from the website.

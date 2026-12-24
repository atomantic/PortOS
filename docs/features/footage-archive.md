# Footage Archive

**Create → Footage Archive** is a local, searchable catalog, separate from the Media
Gallery. A fresh installation includes one starter record. Browsing and search
read this instance only; there is no background sync or live embed.

## Sync and use footage

1. Choose **Sync from Public Footage** to merge the source’s published film
   index and cache poster images on this instance. The archive site reports a
   larger overall collection than its published film index exposes. PortOS
   shows both counts. **Discover more clips** uses the same random browse
   feed as the site, with a pause between requests and at most 100 batches
   per click. Progress counts unique source records, not requests. Run
   another pass if needed; the source does not guarantee exhaustive coverage.
   **Cache preview images** downloads missing posters for catalog entries,
   including entries created by discovery or imported from a file.
2. **Save to archive** stores a specific clip on this instance. **Download
   catalog videos** walks the indexed clips one at a time. It checks
   public-domain status against the source, skips existing files, and stops
   rather than retrying automatically if the source asks it to slow down or
   the archive volume approaches its free-space reserve. Stop and rerun to
   resume from files already stored. Interrupted partial transfers are not
   playable or counted as stored.
3. Click a local preview card to play the clip, or **Copy to gallery** to use
   the regular media picker. The gallery copy preserves provenance and follows
   ordinary gallery sharing rules. **Export MP4** saves a browser copy.
4. A complete rights-reviewed manifest, when available, can be loaded under
   **Import catalog file / export JSON**. Import replaces catalog metadata
   but does not add or delete local files. Keep the original source and credit;
   use **Download catalog JSON** on the archive instance and import it on other
   installs to keep those instances metadata-only.

Clips and poster images live in `data/footage-archive/media/` and are not
federated by the Archive feature. Back up that directory and its sibling
manifest if you want to keep the collection even if the source goes away.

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
`description`, `visualNotes`, `year`, `sourceStartSeconds` and `credit`. The
manifest can also carry `reportedCount` for the source’s advertised total.
`sourceIndexed: true` identifies records found in the source’s film or browse feed.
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

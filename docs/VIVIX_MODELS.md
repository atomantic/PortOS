# Vivix model options

PortOS renders through the [Vivix developer API](https://docs.vivix.ai) (`api.vivix.ai`,
Bearer key). The key lives in Settings → Credentials (`videoGen.vivix.apiKey`) or the
`VIVIX_API_KEY` env var. Vivix has no image generation API, so it is a video backend only.
The schema below was read from docs.vivix.ai on 2026-12-22.

## Two credit ledgers

Vivix keeps two separate balances. They are not interchangeable.

| Ledger | Spends on | Price |
| --- | --- | --- |
| A | `vivix-a1` avatar clips (and `vivix-a1-stream` live sessions) | 2.5 credits per output second |
| W | `vivix-w1.2`, `-auto`, `-fast`, `-ultrafast` video | $0.005–$0.06 per second by speed and tier, plus reference fees |

A W1.2 render with no W credits is refused by Vivix (code 10005) even when the A ledger
has credits. W credit packs unlock specific speeds, so `GET /v1/models` can list fewer
than four W1.2 models for a key.

## Model list and balance cache

`server/services/videoGen/vivixModelCatalog.js` reads `GET /v1/models` and `GET /v1/balance` together,
caches them for 24 hours in `.cache/vivix-model-catalog.json` (with a hash of the key,
never the key), backs off five minutes after a failure, and refetches when the key
changes. The Video Gen settings panel shows both balances and a Refresh models button
(`POST /api/video-gen/vivix-models/refresh`). A model the live list omits is marked in the
picker and refused before any paid upload. Without a live read the full shipped list is
offered. Listed models PortOS does not render yet (the streaming sessions) are named as
unsupported.

## W1.2 video

One endpoint (`POST /v1/videos/jobs`) takes 5–15 whole seconds, 720p/1080p/1440p, the
ratios 16:9, 9:16, 1:1, 4:3 and 3:4, and either keyframes (start and end frame) or
references (up to 8 images, up to 4 audio clips of at most 15 s each). The two modes
cannot mix. PortOS sends a start frame beside references or song audio as reference image
1 with a visible "Image 1 is the opening frame" line, and refuses an end frame combined with
references. W1.2 has no negative prompt field, so a negative prompt rides as an "Avoid:" line.
There is no cancel endpoint: a canceled PortOS job may still finish and bill.

## A1 avatar

`POST /v1/videos/generations` turns a start frame plus driving audio into a lip-synced
720p (or 480p) clip as long as the audio. PortOS offers it in Video Gen (Image mode, a face
and an audio upload) and as the lip-sync lane for Music Video performance shots on the
Vivix backend, which send the shot's song window. PortOS caps one take at 30 s of audio.
An HLS (`.m3u8`) result is remuxed to MP4 with ffmpeg.

## Limits

60 requests per minute per key, 10 concurrent jobs per workspace, 10 MB per uploaded image
or audio file. Uploaded files and outputs are hosted by Vivix.

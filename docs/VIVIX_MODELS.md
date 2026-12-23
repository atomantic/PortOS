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
offered. Listed models PortOS does not use yet (Streaming World sessions) are named as
unsupported.

## W1.2 video

One endpoint (`POST /v1/videos/jobs`) takes 5–15 whole seconds, 720p/1080p/1440p, the
ratios 16:9, 9:16, 1:1, 4:3 and 3:4, and either keyframes (start and end frame) or
references (up to 8 images, up to 4 audio clips of at most 15 s each). The two modes
cannot mix. PortOS sends a start frame beside references or song audio as reference image
1 with a visible "Image 1 is the opening frame" line, and refuses an end frame combined with
references. W1.2 has no negative prompt field, so a negative prompt rides as an "Avoid:" line.
There is no cancel endpoint: a canceled PortOS job may still finish and bill.

Music Video cutaways have Draft (720p) and Final (1080p) sizes; the project's draft and final
resolutions can raise either, up to 1440p. Performance shots render on the A1 avatar and have no
tiers. The parallel render limit (default 1) is on the **Vivix** tab of the media settings.

## A1 avatar

`POST /v1/videos/generations` turns a start frame plus driving audio into a lip-synced
720p (or 480p) clip as long as the audio. PortOS offers it in Video Gen (Image mode, a face
and an audio upload) and as the lip-sync lane for Music Video performance shots on the
Vivix backend, which send the shot's song window. PortOS caps one take at 30 s of audio.
An HLS (`.m3u8`) result is remuxed to MP4 with ffmpeg.

## Avatar Studio (live sessions)

**Media Gen → Avatar Studio** (`/media/avatar-studio`) runs `vivix-a1-stream`, Vivix's
Streaming Avatar beta, which a key must be enabled for. The server opens the session
(`POST /v1/realtime-avatar/sessions`) from a gallery portrait, a persona and a voice from
`GET /v1/voices`, and closes it (`POST .../sessions/{id}/close`). The key never reaches the
browser: the page receives only that session's control socket secret and Tencent RTC (TRTC)
room credentials. Each session has a length cap (1 to 20 minutes, default 5) and Vivix closes
it a minute after the page disconnects. It bills 2.5 A credits a second while open, whether or
not the avatar is speaking.

The page directs the avatar over the control socket. A line is spoken exactly as written,
an uploaded WAV or MP3 is performed, and an optional English motion prompt drives movement.
Chat asks the avatar to answer in character. Vivix documents no download for a session
recording, so **Record take** records the received stream in the browser with MediaRecorder.
Stopping saves it to Media History as H.264/AAC MP4, with the session id, persona and the
lines sent during the take.

The TRTC Web SDK (`trtc-sdk-v5`, ISC) is an optional runtime (`server/runtimes/vivix-live`).
It is downloaded the first time a session starts, never at install or boot.

## Limits

60 requests per minute per key, 10 concurrent jobs per workspace, 10 MB per uploaded image
or audio file. Uploaded files and outputs are hosted by Vivix.

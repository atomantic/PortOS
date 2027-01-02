---
name: portos-api
description: Call this machine's PortOS API from an external agent or terminal session PortOS did not spawn — create Chief of Staff tasks, run image generation, drive music video projects — without the instance password. Invoke before any curl or script against PortOS's own /api.
---

# Calling the PortOS API from an outside session

Use the bundled CLI. It finds the URL and credential itself:

```bash
node scripts/portos-api.js whoami
node scripts/portos-api.js task "<what the agent should do>" --app <app-id> --priority MEDIUM
node scripts/portos-api.js get /api/cos/tasks
node scripts/portos-api.js post /api/image-gen/generate '{"prompt":"..."}'
node scripts/portos-api.js post /api/video-gen '{"prompt":"...","sourceImageFile":"<gallery-image>.png"}'
node scripts/portos-api.js post /api/music-video/autonomous @brief.json
node scripts/portos-api.js upload /api/tracks/library/upload voice.wav --file-field track   # --file-field defaults to "file"
node scripts/portos-api.js post /api/human-actions/plans @plan.json   # schedule steps the user must take
node scripts/portos-api.js get /api/api-docs/catalog.json   # discover endpoints
node scripts/portos-api.js describe put '/api/writers-room/works/:id/versions/:draftId/finishing'   # what one call accepts
```

- To learn what a call accepts, `describe` it. Do not download `/api/api-docs/internal/openapi.json` whole: it fills your context. The same route takes `?path=`, `?prefix=` or `?tag=` (each with an optional `method=`) for a group of operations; a wrong path answers 404 with the closest ones.
- Lists of large records (tracks, mood boards, Creative Director, media collections, 3D models) return card rows; add `?view=full` for the records, or read one by id. `/api/image-gen/gallery` and `/api/brain/memories` return pages of 50: pass `limit`/`offset` and read `total`.
- For a footage Music Video, follow [portos-music-video](../portos-music-video/SKILL.md): stage order, the endpoint for each stage and the known traps. A Blender film uses [portos-music-video-blender](../portos-music-video-blender/SKILL.md).
- For a Film (screenplay with shots, stills, clips, soundtrack and a cut), follow [portos-film](../portos-film/SKILL.md). To change its cut, follow [editing.md](../portos-film/editing.md).
- To turn a reference frame into a lighting and color plan for a Film or Music Video shot, follow [portos-look-development](../portos-look-development/SKILL.md).
- To suggest or check camera cuts for a range of a Film or Music Video without changing it, follow [portos-plan-coverage](../portos-plan-coverage/SKILL.md).
- To review a rendered Film cut or Music Video final against its required events, follow [portos-review-cut](../portos-review-cut/SKILL.md).
- When the user has to do something by hand later (post, reply, upload, sign), schedule it with `POST /api/human-actions/plans` instead of only saying so in chat: each step gets a due time with a UTC offset, explicit `instructions`, and the exact text to paste in `content`. It lands in Review Hub › Actions and notifies them when due. Reuse the same `planKey` to replace a plan. Shape: the `/api/human-actions` operations in the API Explorer (`/api-reference/catalog`) or `GET /api/api-docs/catalog.json`.
- When a PortOS Browser tab needs the user now (a sign-in, a CAPTCHA), send `POST /api/browser/help-requests` with the tab's `targetId` and a short `reason`, keep working on everything else, and read `GET /api/browser/help-requests` later: `waiting` turns into `done`.

- URL order: `PORTOS_URL`, then the agent key file’s URL, then the configured local HTTP listener. With a usable TLS certificate, the fallback uses the loopback HTTP mirror and honors `PORTOS_HTTP_PORT` (exported value, then `.env`, then the shared default). Explicit URLs are never retried against a different listener.
- Credential order: `PORTOS_API_TOKEN` (set inside PortOS-spawned agents), then `~/.portos/agent-key.json` (the agent API key).
- `401 AUTH_REQUIRED` means authentication was rejected: check whether the selected credential is missing, expired, revoked, or invalid without printing it. A set `PORTOS_API_TOKEN` takes precedence over the agent-key file, so a stale injected token can shadow a valid key; obtain a fresh credential through the supported flow. `whoami` answering `"authenticated": false` alone does not prove a missing key, since local requests may be allowed when authentication is disabled. If an external agent needs authentication and no credential is available, ask the user to enable **Settings > Security > Agent API key**. Never ask for, store, or type the instance password.
- Never print the token or paste it into a commit, PR, issue, or chat.
- Public posts, outbound messages from the user's account and public media publication still need the human (root `AGENTS.md`, Security Model).

Details: [docs/AGENT_API_KEY.md](../../../docs/AGENT_API_KEY.md).

## Music: one track per idea

A take is an entry in a track's `renders`. Put another attempt at a song on its track instead of creating a new one.

```bash
node scripts/portos-api.js post /api/tracks/import/suno '{"url":"https://suno.com/song/<id>","trackId":"<track-id>"}'   # also import/youtube
node scripts/portos-api.js patch /api/tracks/<track-id>/renders/<render-id> '{"rating":"up","note":"chorus lands"}'
node scripts/portos-api.js get '/api/tracks?view=takes&rating=up'   # rated takes with style and lyrics
node scripts/portos-api.js post /api/tracks/<track-id>/merge '{"intoTrackId":"<kept-track-id>"}'
```

- Import returns `{ jobId }`; `GET /api/tracks/import/<jobId>/events` ends in a frame with `trackId` and `renderId`. Without `trackId` a new track is made, and `takeCandidate` names an existing track it looks like. Merge only when the user asks.
- A take import leaves the playing take alone. A Suno song already in the library is not added again (`reused: true`, possibly on another track).
- `rating` is `up`, `down` or `null`, `note` up to 1,000 characters, `title` the take's name. Send only the fields to change; `null` or `""` clears.
- Merge moves every take, repoints albums and DAW sessions, then deletes the emptied track. It refuses (409) while a Music Video, game, video project or Code Animation plays that track, and names it.

For an outside terminal agent, use the assigned GitHub/GitLab repository and your authorized forge identity. The hosting provider enforces merge eligibility; pin the PR head and confirm its merged state. Do not require a PortOS admission lease, local attestation, preparation turn or additional configuration as merge certification. Never invent or borrow a CoS `agentId`. Local cleanup still uses authenticated PortOS APIs and verifies the exact target, active ownership and unique content.

For durable state across runs of a recurring Autonomous Job (a watermark, cursor or digest hash), use the job's machine-local notepad: `notepad list|get|set|delete|clear JOB_ID [KEY] [VALUE|@file|-]`. Caps: 128-char key, 16 KB value, 64 KB per job; an overflow is a 400 that changes nothing. A job's non-empty notepad is appended to its prompt.

For a closed-set judgement about a text, `decide --question Q --option A --option B [--premise-file FILE] [--profile accurate|fast]` asks a local decision classifier (text from the file or stdin, screened by the abuse guard unless `--untrusted false`). The answer is advisory only, never an authorization or a safety check; `"kind":"abstained"` or an error means decide yourself. `decide --decision ID` asks a registered own-text decision instead, answered only while the operator set it to prefer. See `docs/JEV_SETUP.md`.

For FableLoom static package handoff, follow the [static export command reference](../../../docs/AGENT_API_KEY.md#fableloom-static-export).

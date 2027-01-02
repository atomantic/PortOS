# SuperCollider runtime

Music Designer renders SuperCollider code offline inside a disposable Docker
container. Start a local Linux-container engine on amd64 or arm64
(Docker Desktop or Docker Engine). PortOS leaves Docker setup to the operator.
The first build is from source and can take 10–30 minutes. The image and
compiler-layer cache require extra disk space.

## Set up or repair

Choose **Set up SuperCollider** in Music Designer, or use the CLI:

```sh
npm run setup:supercollider -- --status --json
npm run setup:supercollider -- --yes
npm run setup:supercollider -- --yes --rebuild
```

When a PortOS update changes the image recipe, the alert in Review and the row
in **Settings → Software** offer **Rebuild SuperCollider**. Renders are refused
until the rebuild passes its probe.

Status alone reads cached evidence. Setup builds a missing or stale image
and probes it with a synthetic stock-UGen render. Repeating setup with the
same image and policy reuses a current passing probe. Setup never runs at
boot. Omit `--yes` to require interactive approval before a build. A failure
prints the bounded build-log tail. Use `--verbose` to capture full progress.

| Readiness | Action |
| --- | --- |
| `docker-missing`, `docker-stopped`, `docker-unsupported` | Install Docker from **Settings → Software** or start a supported engine, then check again |
| `image-missing`, `image-stale`, `unverified` | Run setup |
| `smoke-failed` | Check `smoke.error` and try a rebuild |
| `ready` | The local image and policy match a passing decoded WAV probe |

CLI codes are 0 for success or a status read, 1 for unexpected errors,
2 for an unavailable engine, 3 for declined build, 4 for build failure
and 5 for a failed probe. Evidence is machine-local at
`data/supercollider/runtime-evidence.json`. Setup recreates it after
deletion. If fetching Debian packages fails transiently, retry setup
after confirming the failing registry. Docker retains completed layers.
A source checksum mismatch stops the build.

## Render and save

1. In **Music → Generate → Render**, choose **Code** and **SuperCollider**,
   then enter or generate the source. Its last expression must be a pattern
   such as `Pbind` or `Ppar`. You can give the track a title before saving its
   first take. Writing code does not start a render. If the result exceeds the
   editor's source limit, download the complete generated source instead; the
   current draft is unchanged.
2. Set **Tempo (BPM)** between 40 and 240 (default 120). Select 4–300
   whole seconds and choose **Render preview**. The wrapper seeds the
   interpreter, scores at the session tempo and renders 48 kHz stereo.
   Track progress or cancel from the media queue.
3. Choose **Save as take** while source and preview still match.
   Previews expire after 24 hours. A render alone leaves the track
   unchanged. Saving keeps the exact source, hash, seed, runtime,
   policy and render settings, including the session tempo, as provenance. Compare deterministic
   renders only on the same tested runtime and platform.

## Mix and export separate parts

In **Music → Generate → Render**, with **Code** chosen and the SuperCollider
source in the editor, choose **Open part mixer**. Music Designer has no saved-take
picker, so the mixer works on the code in the editor. SuperCollider renders
the top-level `Ppar` as synchronized stereo pairs. Each part has a waveform, a
level fader, mute and solo. A source comment like
`// PortOS parts: Pad, Bass, Drums` names the parts in order; otherwise
they are numbered. This supports 2–12 independent parts routed by the host;
scores with custom output buses or no top-level `Ppar` can still play as
ordinary stereo. The mixer has its own preview length (20 seconds by default,
or the take length if shorter). The 112 MiB preview budget fits up to 152
seconds for two parts or 25 seconds for twelve. Shorten the preview when the
number of parts puts it over budget.

- **Bounce Mix as Take** saves the current fader, mute and solo settings as a
  stereo Track take. FFmpeg sums the parts and limits the output peak to
  about −1.5 dBFS. The take keeps the mix settings with its render provenance.
  Saving it opens the track in the DAW and closes the mixer, so export the
  stems first if you want both.
- **Export Part Stems to Library** writes each original stereo pair as a
  48 kHz, 32-bit float WAV. Audition or download the stems from the mixer, or
  select them from the music library. Every stem shares the mixer's time
  origin and length. Stem export uses the original signal of every part,
  regardless of fader, mute or solo settings.

For API clients, the [HTTP inventory](API.md) describes
`/api/music/supercollider` status, setup, render, SSE, cancel and audio routes.
The take endpoint, `POST /api/tracks/:id/supercollider/take`, accepts the
preview job ID for ordinary stereo previews. Bounce a part preview with
`POST /api/music/supercollider/renders/:jobId/bounce`. Send `{"mode":"stems"}`
to receive an array of stems with `index`, `name`, `audioFilename` and
`durationSec`. For `mode: "mix"`, send one `parts` entry per zero-based
index with a linear `gain` between 0 and 2 and a boolean `muted`. The mix
lands in the library and becomes an active take when `trackId` is supplied.
Audio and provenance come from the server's verified preview.
Render errors use `SUPERCOLLIDER_*` codes. Check the compiler line and
character for syntax errors, the last returned value for pattern errors,
and the output duration, levels and format for invalid output.

## Boundary and image maintenance

Probe and production renders use the same policy in
`server/lib/superColliderRuntime.js`. Each container runs non-root with
no network, credentials or Docker socket. The root and input mount
are read-only. Output is private to the job, bounded and checked for
regular files and valid decoded audio. Cancellation and timeout force
container removal. An unavailable engine or image refuses the render.

The [recipe and notices](../docker/supercollider/) pin the upstream source,
Debian image and signed snapshot indices. For a base update verify the image
digest and snapshot timestamps, check Debian advisories, verify each
`InRelease` with a trusted Debian archive keyring and refresh
`debian-inrelease.sha256`, tests and notice together. Bump
`SUPERCOLLIDER_RUNTIME_VERSION` when changing a pin. The image-security
workflow produces the SBOM and vulnerability scan. See [GitHub Actions](internal/GITHUB_ACTIONS.md#runtime-image-security-runtime-image-securityyml).

Run the opt-in live boundary suite after setup. CI runs it on native
amd64 and arm64 Linux engines. Verify Docker Desktop on the intended host.

```sh
cd server && PORTOS_SUPERCOLLIDER_LIVE=1 npx --no-install vitest run --configLoader native services/superColliderRender.live.test.js
```

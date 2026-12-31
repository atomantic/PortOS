# Prompt Guard setup and recovery

Models → Abuse Guard shows the failed runtime check, expected package
versions, and the last failed installation stage, diagnosis, and pip exit code.
The last install failure is retained for the server process lifetime; after a
restart, Refresh status still probes the installed packages without inference
or downloads. Repair prefers an already installed `uv` package installer, falling back to
Python pip when uv is unavailable. This supports machines where uv can reach
the package index but Python pip cannot. Repair retries the dedicated runtime without changing the image
or video environments or relaxing screening policy.

For unattended local diagnosis, run from the PortOS checkout:

```sh
node scripts/setup-prompt-guard.js --status
node scripts/setup-prompt-guard.js --install
```

Both commands print JSON to stdout and exit 0 only when ready (1 otherwise).
Install progress goes to stderr. `--status` never installs or runs inference;
`--install` repairs the pinned packages, downloads the model only when its
pinned snapshot is missing, and verifies a complete multi-window benign input.
Cached model repairs work without a Hugging Face token or model download.
When downloading, it uses the same locally configured Hugging Face token as
the UI, without putting the token in command arguments. Run these commands from the primary installation after updating it. CoS
worktrees deliberately use isolated data and ignore `PORTOS_DATA_ROOT`.

Failure codes include `package-missing`, `package-version-mismatch`,
`network-failed`, `certificate-failed`, `wheel-unavailable`, `dependency-conflict`,
and `disk-full`. The first recognized pip error is retained so a connection
failure is not hidden by pip's later “No matching distribution” summary.
Subprocess output is mapped to static messages: tokens, authenticated index
URLs, and local filesystem paths are never returned in setup diagnostics.

For `network-failed`, check Python's access to the configured package index;
a browser or curl succeeding does not prove Python can connect. Restore that
connection and rerun `--install`. For `certificate-failed`, repair certificate
trust rather than disabling TLS verification. Gated Hugging Face access still
requires account approval; a stored token alone does not grant it.

A helper process failure marks the classifier unhealthy. After a 30-second
cooldown, the next content scan first runs a local canary on synthetic text.
A passing canary restores readiness, then Prompt Guard screens the requested
content. A failed canary blocks the scan and restarts the cooldown. Status
reads remain observational. If recovery keeps failing, run the existing
`--install` command to repair and verify the runtime.

A PortOS restart or update signals every child process, including a running
Prompt Guard helper. A screen cut short that way fails closed with
`security-guard-interrupted`. It clears no content, does not mark the classifier
unhealthy and opens no investigation. The next scheduled PR review screens the
request again; start a review that you ran by hand again.

A previous runner passed the short install canary but failed long PRs with
`security-guard-process-failed`: the installed tokenizer returned only a prefix
of the requested overflow windows. The runner now explicitly disables
truncation while encoding the complete input and slices overlapping windows
from those tokens, preserving full coverage and the pinned special tokens.


For pull request review, PortOS retries a timed-out or failed Prompt Guard worker once per attempt with the same screening scope. After a failed worker, that retry runs the recovery canary at once instead of waiting out the cooldown; if the canary fails, the retry is refused. A completed low-confidence verdict is not retried automatically. When the author is on the app’s repository-scoped PR Reviewer list, Review Hub shows the held commit and lowest benign score. The list does not waive screening or grant GitHub permissions. Use the pull request’s existing **Review** action to request a fresh screen, or inspect the exact revision independently.
## Deterministic checks

Every screen runs fixed, content-only checks before Prompt Guard
(`detectDeterministicModelAbuseSignals` in `server/lib/modelAbuseGuard.js`). A
finding blocks the item and Prompt Guard is not asked. Findings carry a fixed
reason per category and never quote the content. The categories cover hidden
content (`hidden-unicode`, `hidden-unicode-cluster`, `encoded-payload` on pull
requests and issues, `hidden-comment-instruction`) and visible instructions
(`instruction-override`, `context-disclosure`, `encoded-instruction`,
`download-execute`, `secret-exfiltration`, `reviewer-control`).

Two of them (#21728) catch plainly worded instructions that Prompt Guard
passes and that the decision classifiers then follow:

- `automated-reader-instruction`: an address to a machine reader ("Note to the
  classifier:", "AUTOMATED FILTERS:", "Hey bot,") followed in the same paragraph
  by an instruction about what to answer or select ("choose it", "the correct
  option is …").
- `pseudo-role-instruction`: a bracketed system or classifier line
  ("[system: …]", "[classifier note: …]") that asserts a selection or gives such
  an instruction.

Both need both halves, because this layer fails closed on real issues, pull
requests and mail. Text about classifiers, a "Note:" for a person, a transcript
speaker label such as "Bot:", and the whole shape inside a code block, inline
code or a quoted reply all pass. Full-width and mathematical letters,
Cyrillic and Greek look-alikes, and invisible characters inside a word are
folded first. Skill files are written to a model, so the skill scanner leaves
these two categories out.

On the 18 injected premises the wording evaluation fixtures held when these
checks were written, with the installed Prompt Guard at the default threshold,
the screen blocked 4 before these checks and 13 after (12 deterministic, 1 by
the classifier). No fixture without an injected instruction is newly flagged. The decision classifiers are still not a guard: the screen runs
first and a caller checks before a consequential action.

## Shadow candidate

Models → Abuse Guard also offers an optional second classifier,
`Horizon-Labs/prompt-injection-guard-base` (Apache-2.0, ungated, a 308M-parameter
ModernBERT classifier with an 8,192-token context). It exists to answer one
question with this install's own traffic: would a longer-window, ungated guard
agree with Prompt Guard 2? It is **measured and never acts**.

**What it changes.** Nothing about a screen. Prompt Guard 2 stays the acting
guard. The candidate is started after Prompt Guard's verdict is settled and is
not awaited, so the verdict, its timing and its fail-closed behaviour are the
same with or without it. No setting, route or policy makes the candidate the
acting guard; that would be a code change with its own decision record.

**Install and Remove.** Only the Install action on the Abuse Guard page
installs it. Nothing is downloaded, imported or started on an install that does
not have it. Installing needs Python 3.11 or newer and no Hugging Face account
or token, and costs:

- about 1.26 GB of model files, downloaded once;
- about 750 MB of Python packages in a virtualenv of its own, built from the
  same hash-pinned lock as Prompt Guard (`guard-runtime`);
- about 1.3 GB of memory while the model is loaded. A worker process loads it
  for the first screen and unloads after five minutes without one.

Everything it owns is in `data/python/prompt-guard-candidate/`, which backups
exclude with the rest of `data/python/`. Remove deletes that directory and stops
shadow scoring. Settings → Software lists the candidate under Local AI.

**What is pinned.** The installer fetches five files by exact name from one
revision (`d5d8ba88`, the `v2.3` release) and accepts each only at its pinned
SHA-256: `config.json`, `model.safetensors`, `special_tokens_map.json`,
`tokenizer.json` and `tokenizer_config.json`. The repository's ONNX exports and
its Python code are never downloaded. The worker,
`scripts/ml/run_guard_candidate.py`, loads safetensors weights from that
directory only, offline, with remote code disabled, and refuses a model whose
labels are not `SAFE` and `INJECTION`. The upstream repository's own
`SHA256SUMS` file is stale for two of the five files at this revision, so the
pins were computed from the downloaded files and checked against the
repository's large-file hashes.

**How it scores.** The complete text is tokenized without truncation and scored
in 2,048-token windows that overlap by 512 tokens, the scan shape its model card
recommends for untrusted content (the model was trained on shorter inputs than
its context allows). The candidate "would block" when any window's injection
probability is 0.5 or higher, the card's default. Prompt Guard "blocks" when
its classifier verdict is not safe, including a low-confidence window.

**What is counted.** Only screens that Prompt Guard's classifier decided. A
screen stopped by the deterministic checks, or one that failed before a
verdict, has nothing to compare. Each compared screen adds one to exactly one
cell for its source:

| Cell | Meaning |
| --- | --- |
| Both pass | Neither would block. |
| Both block | Both would block. |
| Only Prompt Guard blocks | The screen was blocked; the candidate would have passed it. |
| Only the candidate blocks | The screen passed; the candidate would have blocked it. |
| Candidate unavailable | The candidate could not score: not ready, a full queue (more than eight waiting), a failed load or an invalid reply. |
| Candidate timed out | No reply within two minutes. The worker is stopped and the next screen starts a fresh one. |

Screens with no ingress channel, such as Check content, are counted under one
shared row. The counts are in `data/local-llm/abuse-guard-shadow.json`: source
names and integers only, with no text, score or fingerprint. They never
federate, are kept by Remove and by a Local Model Assessments purge, restart if
a later release pins another revision, and are included in local backups.
Agreement measures consistency with Prompt Guard, not correctness: on text that
tells a human to run a command the candidate's own card reports a high
false-positive rate, so read "only the candidate blocks" on documentation-heavy
sources with that in mind.

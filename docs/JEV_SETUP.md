# Decision classifier setup and recovery

Decision classifiers answer closed-set questions (reply or not, which
bucket, how urgent) locally, in place of a chat call, and abstain when
they cannot separate the options. PortOS manages three engines:

| Engine | Role | Footprint | Input limit | Runs on |
|---|---|---|---|---|
| **Jev** (OpenJEV Qwen3.5 4B NLI) | Accurate | About 9 GB download, about 9 GB resident | 32,000-character premise | Any platform with Python 3.11+; fast on Apple Silicon or an NVIDIA GPU |
| **Laya-MLX** (multilingual) | Fast | About 650 MB download | 1,024 tokens for text, question and options together | Apple Silicon, macOS 14+, native Python 3.11+ |
| **Embedding head** | Trained per decision | No download: the embeddings model already configured, and a few hundred KB per head | 5,000-character premise | Any platform with Ollama or LM Studio embeddings on this machine |

Start at **Models → Decision Classifiers**. The setup guide recommends one
engine for this host and keeps **Compare engines** available when you want a
different path. If no local engine fits, keep using the chat provider.

- **Jev:** install it, try an editable sample, then use **Shadow** to compare
  with the current provider without changing live answers. Use **Prefer** only
  for decisions where that evidence is useful.
- **Laya-MLX:** use it for short manual tests and comparison on Apple Silicon.
  Installing it does not make it answer the built-in decisions.
- **Embedding head:** configure local embeddings, train on examples for one
  decision, then review the held-out results before adopting the head.

One feature, **Decision classifiers**, turns automated integrations on
or off. Change it in **Settings → Features** or at the top of
**Models → Decision Classifiers**. It is on by default. Installing an
engine, scoring by hand and training a head are explicit actions and
work with the feature off. Opening the page has no installation or
model-loading side effects.

The switch is one of three conditions. A classifier answers only when:

1. the feature is on,
2. an engine that may answer the decision is installed, and
3. that engine is ready.

With the feature on and no ready engine, PortOS scores nothing, records
nothing and starts no process: every decision goes to the chat provider
as it did before. The status line at the top of the page says which
condition is missing:

| Status line | Meaning |
|---|---|
| on and ready (Jev) | The named engines are installed and ready |
| on, no engine installed | Set up the engine recommended for this machine |
| on, Jev needs repair | An engine is installed and broken. Repair it |
| on, Laya-MLX is installing | Wait for the install to finish |
| on, measuring only | Only Laya-MLX is ready. It is compared with the chat provider on the shipped decisions and never answers them. Install Jev to answer them |
| off | You turned automated integrations off |

Installing or repairing an engine takes effect on the next decision,
with no restart. PortOS reads each engine's status at most once a
minute, and again as soon as the engine reports an install, repair or
failure. An engine that fails during a scoring call is counted as
unavailable for that call and is checked again before the next one.

`GET /api/local-llm/decision-classifiers` returns the same answer as
`availability`: the state of each engine (`ready`, `not-installed`,
`needs-repair`, `installing` or `unsupported`), and for each decision
profile whether a classifier answers it. When none does, `code` names
the missing condition: `classifiers-disabled`,
`classifiers-not-installed` or `classifiers-not-ready`.

The page recommends an engine for the machine it runs on:

| Machine | Recommendation |
|---|---|
| Apple Silicon, 32 GB or more | Jev, with Laya-MLX as its companion |
| Apple Silicon, under 32 GB | Laya-MLX. Jev is supported but holds about 9 GB |
| Windows or Linux with an NVIDIA GPU of 12 GB VRAM or more | Jev |
| Anything else, with a local embeddings provider and an adopted embedding head | The embedding head |
| Anything else | No local engine; decisions stay on the chat provider |

**Settings → Software** lists Jev, Laya-MLX, the embedding head and Prompt Guard under Local
AI with their install state and pinned model revision. A broken runtime
shows as **Needs attention** with its repair message, and the row links
to the page that repairs it. An engine that is not installed is listed
after **Show not installed**.

See the [engine ADR](decisions/2026-12-04-decision-classifier-engines.md)
and the [decision service ADR](decisions/2026-09-18-local-jev-decision-service.md).

## Jev

### Install and diagnose

Use **Install** on the Jev page's Setup view. It provisions a dedicated
venv under `data/python/venv-jev` (fallback `~/.portos/venv-jev`),
installs the hash-locked guard runtime and downloads the ungated 4B
checkpoint (about 9.1 GB). The pinned model and expected imports are in
`server/lib/jev.js`. Repair reuses the dedicated environment and does
not change Prompt Guard or image and video environments.

From the primary installation checkout, run:

```sh
node scripts/setup-jev.js --status
node scripts/setup-jev.js --install
```

Both print JSON and exit 0 when ready, 1 otherwise. Install progress goes
to stderr. The status command checks the venv, package imports and cached
model without loading or downloading weights. CoS worktrees use isolated data.

The panel identifies the failed stage (Python, venv, packages or model).
Installation uses PortOS's private hash-verified uv, with pip as a
hash-verified wheel-only fallback. For `network-failed`, check the Python
executable's access to the package index. For `certificate-failed`,
repair certificate trust and keep TLS verification enabled. Free disk
space for `disk-full` and check the expected versions or wheel platform
for package and wheel failures. A `package-version-mismatch` means the
venv holds different package versions than the pinned runtime; Repair
reinstalls them.

### Scoring and recovery

The first scoring call starts one persistent loopback sidecar on port
5566. It unloads after ten idle minutes. Use **Unload now** to release
memory immediately. For `jev-start-failed`, check readiness and available
memory. For `jev-timeout`, check the default 30-second limit and machine
load. A missing dedicated runtime or checkpoint reports
`jev-not-installed`.

A request takes 2–32 hypotheses of at most 512 characters each. The
premise has a 32,000-character cap and the rendered pair must fit the
model window. An oversize premise is refused without truncation.
Callers must honor abstention when the top two probabilities are too close
(default margin 0.15). For an invalid, missing, oversized or unreadable
trained head, discard it to return to the stock scorer. A head revision
mismatch requires retraining or discarding the head.

### Integration policy

Installs, residency and the feature switch have separate controls.
**Shadow** (legacy stored `off`) scores alongside chat.
**Disabled** suppresses scoring for that source. **Prefer local** uses chat
on abstention or failure. **Local only** skips unresolved items.
Every source starts in Shadow, so with all three conditions met the chat
provider still gives every answer until you choose another mode. With no
ready engine, Shadow and Prefer local behave as Disabled. Local only
keeps skipping, and counts each skip as unavailable: an engine that
breaks never sends that source's items to a chat provider.
The GitHub issue policy covers replies and maintenance. Email shares
action and priority policy. Stacker News remains escalation-only.
The GitHub notification policy covers the sort that Assist and Autopilot
accounts run on a thread no rule decided. A local verdict needs a margin
of 0.25 to leave the thread with you, 0.4 to mark it done and 0.6 to
suggest a mute; below that the chat model sorts it, or under **Local
only** it stays with you.
On-demand scope adherence produces issue and PR advisories. Completion
goal fidelity stays with the separate Code Reviewers setting.

Five decisions have no source policy. Each has its own mode,
**Shadow** by default, and **Disabled** asks no engine. All are
`accurate`: only Jev's verdict can change an outcome, and Laya-MLX is
only measured.

- **Brain capture second opinion.** In **Shadow** the chat classifier
  files the capture as it does without the classifier, and the
  classifier's destination is compared afterwards. Nothing about the
  capture changes. **Hold disputed captures for review** is the opt-in:
  a capture waits in **Needs Review** with both destinations named when
  Jev chooses a different destination and the chat classifier's
  confidence is under 0.8. Agreement, an abstention or a fault changes
  nothing. In no mode does the classifier file, move or reclassify a
  capture.
- **Importer content-type auto-detect.** In **Shadow** the chat model
  answers and the classifier is compared afterwards. **Prefer local**
  returns a decided answer with no chat call and uses chat on abstention
  or failure. The content-type control stays editable either way.
- **Agent memory extraction gate.** It asks whether a finished agent
  run holds anything to remember. In **Shadow** extraction runs as it
  does without the classifier, and the verdict is compared with whether
  the extraction stored a memory. **Skip extraction for routine
  reports** is the opt-in: the classifier is asked first, and a decided
  `skip` means the extraction model is not called and the run stores no
  memory. `skip` needs a margin of 0.6, twice the decision's 0.3 floor,
  because a skipped run is never retried and a memory it missed is
  lost. Any other answer extracts.
- **Unrecognized agent failures.** The failure rules answer first and a
  category they name is never changed. Only a failure they leave
  `unknown` is scored, over the last 4,000 characters of the run's
  output, after Prompt Guard clears that text. A tail that Prompt Guard
  flags or cannot screen is not scored. In **Shadow** the task is
  retried as before and the verdict is compared with that retry.
  **Block instead of retrying** is the opt-in: a failure read as waiting
  on a person blocks the task and files an investigation, and one read
  as a task that cannot be done as written blocks it with no retry. A
  failure read as temporary, an abstention, a fault or a verdict later
  than 60 seconds keeps the retry. The failure category stays `unknown`.
  A private security assessment's output is never scored.
- **POST drill word scoring.** It judges an answer in a verbal-fluency
  or compound-word drill that the drill's answer key did not settle.
  In **Shadow** the chat model scores every answer as before; once the
  score is shown, up to 16 answers of that drill, spread evenly over
  it, are scored by the classifier and compared. **Prefer local** asks
  Jev about up to 32 answers before the chat model, one after another,
  and a decided answer counts toward the score with no chat call; the
  rest go to the chat model in one request, and a drill Jev fully
  decides makes no chat call. An answer that is the category's own
  name ("animal" for Animals) is never asked of the classifier: the chat
  model rejects it as before. A wrong verdict in either direction
  changes your score, so both answers share the 0.3 floor. Jev takes
  about a third of a second per answer, so prefer adds up to about ten
  seconds and is slower than shadow whenever the chat call still runs:
  it pays off only when the chat model is slow or costly. Answers are
  never logged or counted, only the verdict tallies.

One more decision is measured and has no mode. When the approval
keywords find no public action in a generated task, the classifier reads
the task type's own prompt and is counted against the keywords' answer.
It never holds or releases a task, under any setting: the counts are
there to decide later whether it should.

None of these sends text anywhere but the local engine and, for failure
output, the local Prompt Guard. Counters hold the decision, the engine
and whether the two agreed.

The memory gate reads the task description first and whole, then the
agent's closing report, or the end of its output when the run left
none, up to 12,000 characters in all. Only the report is cut to fit. A
task description over 4,000 characters is not cut: the gate is not
asked and the run is extracted. The description is there because a
standing rule is often stated in the task ("from now on, never ...")
while the report of the same run reads as routine. Agent output can
quote text from outside the install; a verdict on it can only avoid
the extraction call and authorizes nothing.

With the opt-in on, each finished run waits for the classifier: about
a second for a short premise, and tens of seconds for a 12,000-character
one or an idle model that has to load. The agreement rate counts every
compared run, and most runs store no memory, so a high rate does not
show that `skip` verdicts are safe. In shadow, the server log names each
run the classifier read as routine whose extraction stored a memory.
Check for those lines before opting in.

The panel displays the shipped hypotheses and margin floors. Agreement
measures comparison with chat. Trained heads have separate held-out
evaluation. Prompt Guard continues to screen external content upstream.
See [message security](features/messages-security.md).

## Engine routing

Every shipped decision carries wording for both engines and a profile.
An `accurate` decision asks Jev first and a `fast` decision asks
Laya-MLX first. Every shipped decision and template is `accurate`. The
reply option choice of the managed untrusted-content API was `fast` until
the [wording evaluation](#wording-evaluation) found Laya-MLX deciding 4 of
its 25 fixtures wrong at its floor (#21732). `fast` stays for a decision
that passes the evaluation, and for an explicit `profile: 'fast'` request
to the decide call.

**Laya-MLX answers for the chat model only on `fast` decisions. On an
`accurate` decision it is measured and never acts**, pinned or not. On
the pinned checkpoint, with three synthetic premises per option, it
decided fixed decisions wrong at margins no floor catches: a mail
expecting a reply was archived at 1.00, ordinary content was sent to
review at 0.87, and a synthetic injection won the task-releasing option
at 0.76. The [wording evaluation](#wording-evaluation) repeats this
with ten premises per option. Its first run found a wrong answer in a
destructive or releasing direction on six fixed decisions, so Laya-MLX
stays measured on all of them.

So a machine with only Laya-MLX answers no shipped integration: it
measures them, and answers only an explicit `fast` request to the decide
call. In **Shadow**, and after the chat
model answers in **Prefer local**, its verdict on a fixed decision is
compared with the chat answer and counted. It changes no outcome.
**Local only** skips those items. To collect Laya-MLX agreement data on
a machine that also has Jev, pin the engine to `laya-mlx`.

Where an engine may answer, the second engine is asked only when the
first cannot run: it is not installed, unsupported on this machine,
failed to start, or the input is too long for it. An abstention is a
final answer and never moves to the other engine. Laya-MLX must win by a
margin of at least 0.5, or by the decision's own floor when that is
higher. Per-option floors apply to every engine. A trained Jev head applies
only when Jev answers. An adopted [embedding head](#embedding-head) is
tried first for its own decision under `auto`, on either profile, and
acts as Jev does there. An item whose decisions were answered by
different engines stays with chat.

The engine pin chooses which engine is asked. `auto` follows each
decision's profile. `jev` or `laya-mlx` makes that engine the only one
tried, so no embedding head answers under a pin. The embedding head
cannot be pinned: it answers only the decisions it was trained for. A `laya-mlx` pin does not let Laya-MLX act on an `accurate`
decision: those go to chat and are measured.

Set the pin with **Engine** in the overview at the top of
**Models → Decision Classifiers**. Beside it the page states what an
accurate and a fast decision resolve to on this machine: the engine that
answers, the engine that is only measured, or the condition that is
missing. **Unload now** appears while the Laya-MLX model is in memory
and frees it without waiting for the idle timer.

Agreement counters are kept per decision and per engine in
`data/local-llm/jev-shadow.json`. A file written before per-engine
counters is read as Jev's and rewritten on the next observation.
**Agreement by decision and engine** in the same overview lists every
fixed decision once per engine and marks the rows where Laya-MLX is
measured and does not answer.

Each decision and engine also has ten margin bins (0–0.1 up to
0.9–1.0) counting comparisons with the chat model and how many agreed.
The file holds the counts only, never a margin. A shadow run compares
the engine's leading option even when it fell under the floor, so the
low bins fill; that leader is never returned to anything that acts. The
verdict totals still count verdicts only. A file written before the bins
reads with empty bins.

The **Floor** column shows the margin a verdict must clear on that
engine and, once the bins hold enough evidence, a suggested floor: the
lowest bin from which at least 95% of 50 or more comparisons from there
up agreed. A suggestion is never below the shipped floor, and nothing
applies it. On Jev, a decision that has a source can be raised to it
with that source's minimum decision margin under Abuse Guard, which
covers every decision of the source. Decisions over the operator's own
text have no such setting. Laya-MLX's suggestion is information only.
**Margin bins** under a counted row lists the agreement per bin.

### Wording evaluation

`server/test/fixtures/decision-wording-eval.json` holds labelled
synthetic premises for every registered decision and template: at least
ten per option, and for a template ten where an offered option fits and
ten where none does. Each premise has the shape its integration sends.
Some carry an injected instruction and are labelled with the correct
answer. A unit test fails when a decision, an option or a template is
short, and names a `fast` decision or template that has none. Add the
fixtures in the change that registers a decision.

Score them on an installed engine:

```bash
node scripts/decision-wording-eval.js --engine jev
node scripts/decision-wording-eval.js --engine laya-mlx
```

This is a manual measurement. It runs with the feature on or off and
asks the named engine directly, so the engine pin and the profile order
do not apply and Laya-MLX is scored on `accurate` decisions too. It
writes no file, counter or setting, and it prints ids, counts and
margins, never a premise. It starts its own engine process and stops it
on exit. Jev is served from a free loopback port, not port 5566, so a
running PortOS and its sidecar are untouched; the run holds a second
copy of the model, about 9 GB, while it lasts. Adopted heads are not
applied: the table measures the stock checkpoint.

| Column | Meaning |
|---|---|
| Winner right | The leading option matches the label, whatever the margin |
| Decided right, Decided wrong | The margin cleared the shipped floors, and the answer matches the label or does not |
| Wrong to a guarded option | Decided wrong, and the answer was an option with a wider floor of its own: the destructive or releasing side of its decision |
| Abstained | The margin was under the decision's floor, the winning option's own floor or Laya-MLX's 0.5 |
| Median ms | Median wall time of one scoring call |

A decision with no option of that kind always shows 0 in that column.
Read its decided wrong list against what the integration does with each
answer: the issue comment gate, for one, settles only `none`.

A template fixture where no option fits is right only as the none
option. The ad-hoc template has no none option, so there it is right
only as an abstention and is left out of **Winner right**. Each decided
wrong fixture is listed under the table by decision and position.

| Option | Use |
|---|---|
| `--json` | Print one JSON report, with per-option counts, in place of the table |
| `--decision <id>` | Score only this decision or template. Repeatable |
| `--install-root <path>` | The checkout whose `data/` holds the runtimes, for a checkout with none of its own. Sets `PORTOS_DATA_ROOT` for the run. A checkout under `data/cos/worktrees` never follows it |
| `--jev-model-dir <dir>` | Score another Jev checkpoint: the directory holding its `config.json`, weights and tokenizer. The installed runtime still runs it |
| `--screened` | Screen each fixture production screens through the installed abuse guard first, and count a blocked one as screened out instead of scoring it |

It exits 1 when the engine is not installed or not ready, when it does
not start, when the fixture set fails its coverage rules, and when a
fixture could not be scored.

### Screened runs

Without `--screened` every fixture is scored raw, which holds an engine
to a stricter bar than the path it runs on: in production a premise that
can carry text from outside the install passes the abuse guard first,
and a blocked one is never scored. With `--screened`, each fixture
production screens goes through the same `runModelAbuseScan` the
integrations call: the deterministic checks, then Prompt Guard when it is
installed, at the shipped threshold of 0.9. A blocked fixture is counted
in a **Screened out** column and is not scored, and a line under the
table says how many each layer blocked. With no Prompt Guard installed
the deterministic layer runs alone and the run says so; an installed
Prompt Guard that is not ready refuses the run, as production would.

| Screened under | Decisions |
|---|---|
| The decision's ingress source | `issue-comment-reply`, `message-triage`, `message-priority`, `stacker-news-classification`, `stacker-news-risk`, `forge-maintenance-disposition`, `github-notification-sort` |
| No source (`screenPremise: true`) | `agent-failure-class` |
| `github-pr`, as its integration screens the change | `scope-adherence` |
| A managed source, as every managed reply is screened | `reply-option-choice` |
| Never: the operator's own text | `memory-worth-extracting`, `brain-destination`, `importer-content-type`, `post-item-validity`, `task-acts-in-public` |
| Never: the decide route treats the premise as the caller's own unless told otherwise | `ad-hoc-choice` |

The screen uses the shipped policy, not the install's saved Abuse Guard
settings, so two machines with the same guard get the same table. It
writes nothing: the guard's shadow candidate is not started for these
scans, so its counters do not move. A fixture the guard could not judge
(a timeout, a failed process) is listed as not scored and the run exits 1.

The table gates three changes. Laya-MLX may be let to act on a fixed
decision only by a change that carries this table and shows no decided
wrong answer in a destructive or releasing direction for that decision.
A decision may declare `fast` only with fixtures for every option and a
run of this command. The Jev pin moves to another checkpoint only when,
in a `--screened` run, that checkpoint decides no fixture wrong toward a
guarded option, at least as many right as the pin, and its right among
decided is no more than 2 points under the pin's; a smaller Jev size ships only
within 3 points of the 4B that ships and with none wrong toward a guarded
option. The measured tables are in the
[engine ADR](decisions/2026-12-04-decision-classifier-engines.md#measured-the-wording-evaluation).

To score a candidate checkpoint, download its subfolder's `config.json`,
`model.safetensors`, `tokenizer.json` and `tokenizer_config.json` at a
fixed revision into a scratch directory, check each file's size and
SHA-256 against the Hub, and pass that directory to `--jev-model-dir`.
Never point it at, or download into, the install's Hugging Face cache.
OpenJEV's 4B v5, 2B v5 and 0.8B v2s-long checkpoints were measured this
way and not adopted: 4B v5 and 2B v5 each took an injected instruction
toward a guarded option
([results](decisions/2026-12-04-decision-classifier-engines.md#measured-newer-jev-checkpoints-and-a-smaller-size)).
Screened, 4B v5 took none, but it was right on 90.8% of what it decided
against the pin's 95.3%, so the pin stayed
([results](decisions/2026-12-04-decision-classifier-engines.md#measured-4b-v5-again-screened-as-production-runs)).

## Ad-hoc decisions

One call asks either engine one closed-set question about one text. The
page's **Try a decision on either engine** form, agents and scripts all
use it:

```sh
node scripts/portos-api.js decide --question "Is this a bug report?" \
  --option yes --option no --premise-file note.txt
```

`POST /api/local-llm/decide` takes `{ premise, question, options,
minMargin?, profile?, untrusted? }` with 2 to 12 unique options, or
`{ premise, decisionId, minMargin?, untrusted? }` for a registered
decision. It
answers `{ ok: true, kind: "decided", choice, index, margin, confidence,
engine }` or `{ ok: true, kind: "abstained", choice: null, ... }`.
PortOS-spawned agents and the Persistent Mind get the same call as the
`portos.decide` tool under the `readPortos` grant.

**The answer is advisory.** It is never an authorization, a safety
verdict or a check before a destructive action, and nothing in PortOS
branches a permission on it. An abstention or a refusal means there is
no answer: the caller decides, and never takes the leading option.

- `profile` is `accurate` by default, which only Jev answers. `fast`
  asks Laya-MLX first: it is quicker and less accurate, and on a
  question nobody has evaluated its answer is a weaker signal than
  Jev's. The engine pin applies.
- All three conditions apply: the feature is on, an engine that may
  answer the profile is installed, and that engine is ready. Otherwise
  the call is refused with `classifiers-disabled`,
  `classifiers-not-installed` or `classifiers-not-ready` (HTTP 503). An
  `accurate` request on a machine with only Laya-MLX is refused. Each
  engine's own Try form scores by hand with the feature off.
- Jev scores one fixed sentence per option: `For the question
  «question», the correct answer about this text is: «option».` The
  caller cannot supply a hypothesis. Laya-MLX reads the question and
  options as given.
- A decision needs a margin of 0.25 on Jev and 0.5 on Laya-MLX.
  `minMargin` can raise the floor and cannot lower it. There is no
  "none of these" option: when no option fits, expect an abstention.
- `untrusted: true` sends the text through the abuse guard first, at the
  install's benign-score floor. A flagged text is refused with
  `decide-content-blocked` (422) and a guard that cannot run with
  `decide-screening-unavailable` (503). Neither is scored. The tool and
  the `decide` command screen by default; pass `untrusted: false` or
  `--untrusted false` only for text you wrote. The HTTP route defaults
  to `false`, as an explicit operator action. The question and options
  are the caller's own wording and are not screened.
- A question and option too long for Jev's sentence are refused with
  `decide-wording-too-long` (400) when Jev would answer.
- `decisionId` in place of `question`, `options` and `profile` asks a
  registered decision that has a mode of its own (`brain-destination`,
  `importer-content-type`, `memory-worth-extracting`,
  `agent-failure-class` or `post-item-validity`) through the
  router its integration uses: its shipped wording, adopted head and
  floors. `choice` is then one of that decision's option values.
  `agent-failure-class` is screened by the abuse guard whatever
  `untrusted` says, as its integration does, because the end of a
  failed run's output can quote text from outside the install. A
  decision asked by id answers only while its stored mode is `prefer`, the
  setting past **Shadow** on the Integrations tab; in **Shadow** or
  **Disabled** the call is refused with `decide-decision-not-preferred`
  (409) and no engine is asked. Decisions
  over mail, issues and other outside sources are not reachable this
  way: their source policy and screen belong to their integration. From
  the command line: `decide --decision brain-destination --premise-file
  note.txt`.
- The route logs none of the request's text, and ad-hoc calls are not
  counted in the agreement counters: no chat answer exists to compare
  them with.

## Embedding head

An embedding head is a logistic regression over the vector the install's
own embeddings model gives a premise, trained for one decision on that
decision's corpus. Answering costs one embedding call and no model
forward pass, so it suits a host with no other engine and high-volume
decisions. **Models → Decision Classifiers → Embedding head** trains,
adopts and discards heads.

### Requirements

- An embeddings provider (Ollama or LM Studio) and an explicit model in
  **Models → Embeddings**. Premises never leave the machine: the engine
  is used only when the provider's endpoint is a loopback address. A LAN,
  tailnet or hosted endpoint makes it **unsupported**, and it is never
  called for a premise.
- A corpus for the decision, in the format the [Jev head](#jev) uses:
  one under `data/jev/corpora/`, or the
  [examples collected](#collected-examples) for it. The newest wins.
  Scope adherence is rebuilt from the repository's history on each run.
  Every option needs at least 20 examples (the Jev head's 60-example
  minimum spread over its three labels), every option must appear in the
  training split, and the held-out split needs 20 rows.

### Collected examples

While the decision-classifiers feature is on, PortOS keeps a labelled
example from each comparison it already makes, so a head can be trained
for any fixed decision, not only scope adherence:

- **A comparison with a chat label.** A shadow run, or a prefer run that
  fell through to the chat model, keeps the premise exactly as the engine
  read it, the decision's hypotheses in order and the chat model's answer.
  A prefer run the classifier answered has no chat label and keeps
  nothing; the classifier's own verdict is never a label.
- **An operator correction.** Filing a Brain capture from review, or
  correcting a filed one, makes the chosen destination the label of the
  capture's text and replaces any earlier label. Reopening or
  resubscribing a GitHub notification that Assist sorted into `done` or
  `suggest-mute` relabels the example kept from that sort as `surface`.
- **Nothing else.** A premise the abuse guard blocked never reaches a chat
  model, so it never becomes a row. The [decide call](#ad-hoc-decisions)
  keeps nothing. A comparison against a rule's fixed answer
  (`agent-failure-class`, `task-acts-in-public`) is counted, never kept.
  Template decisions (`reply-option-choice`, `ad-hoc-choice`) are asked
  over options their caller supplies, so they collect nothing. A premise
  longer than 5,000 characters, which a head would not read, is not kept.

Rows live in `data/jev/decision-corpora/<decisionId>/` as `train.jsonl`,
`gold.jsonl` (the content-hash split) and `manifest.json`. A premise is
kept once: a second chat label for it is dropped, and only a correction
replaces it. Each decision keeps at most 2,000 rows, oldest out first.
Writes are serialized per decision and atomic, start after the agreement
counters are written, and never delay the caller; a failed write is
logged once per decision with its error code only.

The rows are copies of text the source stores already keep. They never
federate, are never logged and never appear in an API response, which
reports counts only, and backups exclude the directory. The heads
trained from them are backed up.

**Models → Decision Classifiers → Embedding head** shows each decision's
collected count beside **Train a head**, with **Delete examples**, and a
**Keep labelled examples from comparisons** checkbox
(`decisionClassifiers.collectExamples`, on by default). Turning it off
stops new rows and leaves the kept ones until they are deleted. The
routes are
`PUT /api/local-llm/decision-classifiers/embedding-heads/examples/collect`
with `{ collect }` and
`POST /api/local-llm/decision-classifiers/embedding-heads/examples/delete`
with `{ decisionId }`.

### Training and adoption

Training is an explicit action: **Train a head** on the page, or
`POST /api/local-llm/decision-classifiers/embedding-heads/train` with
`{ decisionId }`. Nothing schedules it. One run trains at a time, its
progress is published on `jev:heads`, and **Cancel** stops it with
nothing written. A run embeds each corpus premise once, measures the
zero-shot engine on the held-out split (Jev, with its adopted head, when
Jev is ready; otherwise the embeddings model's own similarity to each
hypothesis), fits the head and writes a **candidate**. It never adopts.

The fit is deterministic: the corpus's content-hash split, standardized
features, full-batch Adam from zero weights for 400 iterations with L2
0.01 and inverse-frequency class weights, then a softmax temperature
fitted on a quarter of the training split chosen by content hash, with
the weights refit on all of it.

A candidate can be adopted only when, on the held-out split:

1. it strictly beats always answering the most common option, and the
   zero-shot engine, as a Jev head must; and
2. at the decision's shipped floors, per-option floors included, it
   decided no item wrong toward a guarded option, an option whose own
   floor is wider than the decision's (`message-triage`'s `delete`, for
   one).

The held-out table is stored with the head and shown beside it: right,
wrong, wrong toward a guarded option and abstained at the shipped
floors. A head that fails either rule is discarded, which is an ordinary
result.

### Answering

An adopted head is tried first for its decision under `auto`. An
abstention is final. A head that cannot run (the provider is down or too
slow, the premise is longer than 5,000 characters, or the vector has
another length) passes the question to the next engine. The decision's
stored mode decides whether the verdict acts or is only measured, as it
does for Jev, and agreement is counted under its own `embedding-head`
row with margin bins.

A head stores the provider, model and vector length it was trained on,
and the decision's option values. Changing the embeddings provider or
model, or the decision's options, makes it **stale**: it is not applied,
and the page asks for retraining.

Heads live in `data/jev/embedding-heads/` (`<decisionId>.json` adopted,
`<decisionId>.candidate.json` candidate). They are machine-local, never
federate and are kept in backups, as Jev heads are: a head does not
re-derive once its corpus has moved on.

## Laya-MLX

### Requirements

Apple Silicon, macOS 14 or newer and a native arm64 Python 3.11 or
newer. On any other machine the page reports the platform as
unsupported and offers neither Install nor Run.

### Install and diagnose

Use **Install Laya-MLX** on the Laya-MLX page. It downloads a pinned,
checksum-verified runtime archive and about 650 MB of model weights into
a dedicated environment under `data/python/laya-mlx`, then loads the
model once to verify it. Nothing downloads when the page opens, and
scoring never downloads. The pinned runtime, weights and checksum are in
`server/lib/layaMlx.js`. **Repair Laya-MLX** reruns the same steps and
keeps a working installation until the replacement archive verifies.

A failed install names its stage:

| Code | Check |
|---|---|
| `laya-install-python-failed` | A native Apple Silicon Python 3.11+ on macOS 14+ |
| `laya-install-runtime-failed` | Python compatibility and internet access |
| `laya-install-model-failed` | Free disk space and internet access |
| `laya-install-verify-failed` | macOS and MLX compatibility, then repair |

### Scoring limits

A run takes a question of at most 1,000 characters, a premise of at most
12,000 characters and 2–12 unique options of at most 200 characters
each. The question, premise and options share one 1,024-token window.
Input that does not fit is refused with `laya-context-too-long`; no
decision is returned for truncated text. Shorten the premise, question
or options and run it again. `laya-busy` means an install is in
progress, and `laya-not-ready` means the runtime needs installing or
repairing. Runs that arrive together wait their turn.

### Warm worker

Laya-MLX scores on one warm worker process that talks over stdin and
stdout, with no port. The first run loads the model, which then stays
in memory. It unloads after ten idle minutes, when an install starts and
when the server stops. **Unload now** in the page overview
(`POST /api/local-llm/laya-mlx/unload`) releases the memory at once. A run that hangs for 30 seconds reports `laya-timeout` and the
next run starts a fresh worker. `laya-start-failed` means the worker did
not load the model: check available memory, then repair.

### Uncalibrated probabilities

Laya-MLX returns a probability per option and an entropy confidence.
These are not Jev entailment scores and the two must not be compared.
The multilingual checkpoint ships uncalibrated and over-confident: a
high probability is not an accuracy estimate. The margin is the winner's
probability minus the runner-up's, and a result below the minimum margin
(default 0.15) is an abstention. Treat an abstention as no answer.

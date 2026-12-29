# Decision classifier setup and recovery

Open **Models → Decision Classifiers**. The page recommends an engine for this
machine and offers **Compare engines**. Open an engine's Setup view to install
it, then use its Try form to score a sample.

| Engine | Requirements and footprint |
| --- | --- |
| Local Classifier | Python 3.11+, about 9 GB for the checkpoint and 9 GB resident. Apple Silicon and NVIDIA GPUs accelerate scoring. |
| Fast Local Model | Apple Silicon, macOS 14+, native arm64 Python 3.11+, and about 650 MB for weights. |
| Embedding head | Ollama or LM Studio embeddings on loopback and a trained head for the decision. Uses your configured local model. |

**Settings → Features → Decision classifiers** is on by default and controls
automated integrations. Install, manual scoring, and head training work with
it off. An integration needs the feature on and an eligible engine installed
and ready. Install or repair takes effect without restarting PortOS.
**Settings → Software → Local AI** lists installed revisions and links
**Needs attention** entries to their repair pages.

The page overview shows readiness, which engines can answer each profile,
and which are measured alongside chat. An installation in progress needs
time to finish. For **Needs repair**, follow the engine checks below. The
same status is available under `availability` from
`GET /api/local-llm/decision-classifiers`.

See the [engine ADR](decisions/2026-12-04-decision-classifier-engines.md) for
routing, design rationale and evaluation, and the
[decision service ADR](decisions/2026-09-18-local-jev-decision-service.md)
for the service boundary.

## Local Classifier

### Install and diagnose

Choose **Install** in **Local Classifier Setup**. From the primary
installation checkout you can also run:

```sh
node scripts/setup-jev.js --status
node scripts/setup-jev.js --install
```

Both print JSON and exit 0 when ready, 1 otherwise. Status checks the
dedicated environment and cached checkpoint without loading or downloading
weights. Install sends progress to stderr. It uses `data/python/venv-jev`
or the fallback `~/.portos/venv-jev`. **Repair** reinstalls the pinned
runtime in that environment.

| Failure | Check |
| --- | --- |
| Python or venv setup | Python 3.11+ and a writable runtime directory |
| `network-failed` | Package index access from the Python executable |
| `certificate-failed` | Repair certificate trust and keep TLS verification on |
| `disk-full` | Free space for the runtime and checkpoint |
| Package or wheel failure | Python version and platform wheel compatibility |
| `package-version-mismatch` | Run Repair to restore pinned package versions |
| `jev-not-installed` | Run status and install the missing runtime or checkpoint |

### Scoring and recovery

The first score loads the model through a loopback sidecar on port 5566.
It unloads after ten idle minutes. Use **Unload now** to release memory
immediately. For `jev-start-failed`, check readiness and available memory.
For `jev-timeout`, check machine load and the default 30-second limit.

A manual request takes 2–32 hypotheses of at most 512 characters each and
a premise of at most 32,000 characters. The rendered pair also has to fit
the model window. Shorten oversize input and honor abstentions. If the trained
Local Classifier head is invalid, unreadable or incompatible with the checkpoint,
discard it to return to the stock scorer or retrain it against the installed
revision.

### Integration policy

Open **Integrations** to inspect the decisions, hypotheses and floors before
changing a mode. In **Shadow**, chat answers and the local result is measured.
**Disabled** suppresses scoring. **Prefer local** falls back to chat on
abstention or failure. **Local only** skips unresolved items, including when
an engine needs repair. Defaults start in Shadow where the integration has
a mode.

For Brain captures, **Hold disputed captures for review** can hold a capture
in **Needs Review** when the local destination differs and chat confidence
is below 0.8. See [Brain](features/brain-system.md). Other operator-text
decisions have controls on the same tab. Review the per-engine agreement and
margin bins before opting in. An agreement rate includes routine cases, so
also inspect specific disagreements when evaluating a mode that skips work.
[Prompt Guard](features/messages-security.md) screens the external content
that requires it before local decision scoring.

## Engine routing

Leave **Engine** on `auto` to follow each decision's profile or use the
overview's selector to pin Local Classifier or Fast Local Model. An adopted
embedding head is eligible for its own decision under `auto`. Fast Local Model
can answer an explicit `fast` request and is measured on shipped `accurate`
decisions. A machine with only the Fast Local Model therefore needs another
eligible engine to answer those integrations locally. The overview shows the
resolution for both profiles and counts agreement per decision and engine.

### Wording evaluation

Run the labelled fixtures on an installed engine, even with integrations off:

```sh
node scripts/decision-wording-eval.js --engine jev
node scripts/decision-wording-eval.js --engine laya-mlx
```

Use `--json` for structured output. Use `--screened` with an installed
Abuse Guard to apply production screens and count blocked fixtures
separately. The run measures the stock checkpoint, prints counts and margins,
and leaves settings, heads and agreement counters untouched. Local Classifier
uses a separate loopback port and holds another copy of the model while it runs.

## Ad-hoc decisions

Use **Try a decision on either engine** or call the shared decide endpoint:

```sh
node scripts/portos-api.js decide --question "Is this a bug report?" \
  --option yes --option no --premise-file note.txt
```

The [API tool contract](API_TOOL_CONTRACT.md) describes `portos.decide`.
`POST /api/local-llm/decide` takes `premise`, `question`, and 2–12 unique
`options`, with optional `profile`, `minMargin` and `untrusted`. Treat the
result as advice and honor `kind: "abstained"` with `choice: null`. The
default profile is `accurate`. Minimum margins are 0.25 for Local Classifier
and 0.5 for Fast Local Model. `minMargin` can raise these floors. If the
Local Classifier's rendered options are too long, shorten them and retry
after `decide-wording-too-long` (400).

`classifiers-disabled`, `classifiers-not-installed` and
`classifiers-not-ready` (503) identify the missing eligibility condition.
The tool and CLI screen premises by default. Use `--untrusted false` or
`untrusted: false` only for text you wrote. The HTTP route expects
`untrusted: true` for an external premise and defaults to false.
`decide-content-blocked` (422) and `decide-screening-unavailable` (503)
refuse scoring.

Use `--decision <id>` in the CLI or `decisionId` in place of `question`,
`options` and `profile` to use a registered decision's shipped wording
and floors. Supported IDs are `brain-destination`, `importer-content-type`,
`agent-failure-class` and `post-item-validity`.
They require the decision's opt-in mode past Shadow
(`decide-decision-not-preferred`, 409, otherwise). The failure classification
always screens its premise.

## Embedding head

In **Models → Embeddings**, configure an explicit model on a loopback
Ollama or LM Studio endpoint. Then open **Decision Classifiers → Embedding
head**. An external endpoint shows as unsupported. The training corpus is
the newest supplied corpus under `data/jev/corpora/` for the decision or
the collected examples. Each option needs at least 20 examples and coverage
in the training split. The held-out split needs at least 20 rows.

### Collected examples

The feature collects eligible labelled comparisons and operator corrections
locally. **Keep labelled examples from comparisons** stops future collection
when turned off. **Delete examples** clears stored rows for a decision.
Backups exclude the collected examples and include trained heads.

### Training and adoption

Choose **Train a head** for the decision. **Cancel** stops the training run.
Review the candidate's held-out table before adopting it. Adoption requires
beating the majority answer and zero-shot baseline and making no wrong
decisions toward guarded choices at shipped floors. A stale head needs
retraining after the embeddings provider, model or decision options change.
**Discard** returns the decision to the usual engine routing.

## Fast Local Model

### Install and diagnose

Choose **Install Fast Local Model** to download and verify the runtime and
model in `data/python/laya-mlx`. **Repair Fast Local Model** verifies a
replacement before discarding a working install.

| Failure | Check |
| --- | --- |
| `laya-install-python-failed` | Native arm64 Python 3.11+ on macOS 14+ |
| `laya-install-runtime-failed` | Python compatibility and network access |
| `laya-install-model-failed` | Free disk space and network access |
| `laya-install-verify-failed` | macOS and MLX compatibility, then repair |
| `laya-not-ready` | Install or repair the runtime |
| `laya-busy` | Wait for installation to finish |
| `laya-start-failed` | Check available memory, then repair |
| `laya-timeout` | Check machine load. The next run starts a fresh worker. |

A manual score takes a question of up to 1,000 characters, a premise of up
to 12,000 characters and 2–12 unique options of up to 200 characters each.
They share a 1,024-token window. For `laya-context-too-long`, shorten the
input and retry. The worker unloads after ten idle minutes or when the
server stops. Use **Unload now** to release memory immediately.

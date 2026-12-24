# Grok Bot box — free local Persistent Mind

**Audience:** PortOS installs running on a **Grok Bot box** (CPU-only, ~16 GB RAM, no GPU) and similar modest hosts.

## Recommended topology

| Role | Where it runs | Default |
| --- | --- | --- |
| **Persistent Mind** | Local **Ollama** API provider | **Qwen2.5 7B Instruct (Q4)** — `qwen2.5:7b-instruct` (alias: `qwen2.5:7b`) |
| **Coding tasks** | Cloud CLIs / harnesses | **Cursor Agent** / **OpenCode Zen** (and other subscription CLIs you enable) |

Keep the mind free and local. Do **not** point coding agents at a CPU-bound 27B/vLLM stack on this host — those presets need a GPU workstation (see [Recommended coding-agent setup](./local-llm-runtimes.md#vllm-on-rtx-3090), [SGLang](./local-llm-runtimes.md#sglang-on-hopper-or-blackwell), [Fleet LLM host](./fleet-llm-host.md)).

## Why this default

- Persistent Mind is an always-on conversational agent with optional tool grants. A tool-capable ~7B instruct model fits ~16 GB RAM at Q4 and stays responsive enough for wake turns.
- Cursor / OpenCode Zen already own the coding harness (worktrees, tools, PRs). Using them for coding avoids pretending a CPU box is a 27B coding workstation.
- The built-in `ollama` provider is a Direct API lane — the reliability path Persistent Mind prefers over TUI scraping.

## Setup UI

PortOS shows a setup card for the Persistent Mind here:

- **Models → Runtimes** (`/models/llms-runtimes`)
- **Chief of Staff → Mind → Settings** (AI profile drawer), until a provider or model is chosen

The card has two versions:

- **Free local Persistent Mind** appears on hosts with no usable NVIDIA GPU that are not Apple Silicon Macs, on hosts with 20 GB of RAM or less, and on Apple Silicon Macs with less than 32 GB.
- **Recommended: Ollama + Inkling 2 Mini** appears on every Apple Silicon Mac with 32 GB or more, without warnings. It reads **Recommended: Splash + Inkling 2 Mini** instead when Splash is already installed, or is already serving Inkling 2 Mini.

A Windows PC with an RTX 3090 (24 GB) gets neither, and nor does another NVIDIA host with more than 20 GB of RAM.

The **Free local Persistent Mind** card:

1. Detects whether Ollama is installed and answering.
2. Offers **Install Ollama** / **Start Ollama** / **Pull Qwen2.5 7B Instruct** via the existing local-LLM APIs.
3. Enables the built-in `ollama` provider and pins the recommended model.
4. Optionally sets the Persistent Mind profile to that provider/model.

Copy on the card states that this is the default for **Grok-box / CPU-only / no-GPU** hosts, and warns against 27B / vLLM presets.

Applying the card never downloads weights; installing, starting and pulling are separate buttons. The endpoints are searchable under `/api/local-llm` in the [API Explorer](../API.md).

## Guardrails

- **No GPU / low RAM:** the recommendation includes explicit warnings; expect slower CPU inference.
- **Heavy presets suppressed:** hosts on this path should not be steered to Qwen3.8-27B, vLLM, or SGLang as the default. A Windows PC with an RTX 3090 keeps the **Recommended coding-agent setup** card instead and gets no Persistent Mind card.
- Hardware gates on catalog entries (e.g. 27B `minMemoryGb: 32`, vLLM `requiresNvidiaGpu`) still hide unavailable options in the library.

## Related

- [Claude Ollama setup](./local-llm-runtimes.md#claude-ollama) — local model behind the Claude Code harness (optional coding path once Ollama is up)
- [Persistent Mind / CoS enhancement](./chief-of-staff.md#hybrid-memory-search-and-local-models)
- [Product surfaces](./product-surfaces.md)

# Local LLM runtimes

Manage servers in **Models → Runtimes** and enable presets in **AI Providers**. Keep these endpoints on loopback. For private fleet inference, see [dedicated host setup](./fleet-llm-host.md).

| Host | Runtime | Default API |
| --- | --- | --- |
| Apple Silicon, macOS 14+ | [MTPLX](#mtplx-on-apple-silicon) native MTP | `http://127.0.0.1:8000/v1` |
| NVIDIA RTX 3090 (24 GB), Windows or Linux | llama.cpp on demand; [existing vLLM](#vllm-on-rtx-3090) remains supported | `http://127.0.0.1:5568/v1` (llama.cpp) |
| NVIDIA H200 or Blackwell, Linux or WSL2 | [SGLang](#sglang-on-hopper-or-blackwell) | `http://127.0.0.1:18021/v1` |
| Hardware supported by llama.cpp | [llama-server](#speculative-decoding-in-llama-server) with compatible base and draft GGUFs | Use the configured runtime port |

## Pick a model by job

| Job | Start with | Why |
| --- | --- | --- |
| Repository work on a supported Apple Silicon Mac | **Inkling 2 Mini via Splash + Claude Code** | PortOS's managed coding setup. Ollama's native MLX build or MTPLX are alternatives; the Splash endpoint serves text, not vision. |
| Voice Call brain | **Gemma 4 26B via Ollama** | PortOS's local Voice tool-and-chat test passed 24 of 24 cases over two runs. This is the language model, not the Piper voice or a realtime speech-to-speech model. |
| Everyday chat and light image analysis on tighter memory | **Gemma 4 E4B** | Smaller than the 26B voice pick. Use Qwen2.5 7B Instruct for the existing CPU-only Persistent Mind setup. |
| Compact structured output | **Granite 4.2 8B** | A distinct reason to keep another small model: constrained output and document-grounded work. |
| OCR and translation | **GLM-OCR** / **TranslateGemma 4B** | Use a specialist for extraction or translation rather than installing another large general model. |

The recommended catalog is for new installs, not an inventory. Retiring a
suggestion does not remove downloaded models or switch saved providers, and
older cross-backend IDs remain recognized.

### Qwen4 35B-A3B: benchmark before switching

[Unsloth's Qwen4 guide](https://unsloth.ai/docs/models/qwen4) documents text-only MLX and a llama.cpp route that requires
[Qwen4 support from #33626](https://github.com/ggml-org/llama.cpp/pull/33626). The [GGUF weights](https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF)
are split: one file has the model plus the MTP head and another has the Engram
lookup table. A runtime needs to load both; vision also needs a projector.
The 1M native context is not a practical default on every machine.

Start a controlled trial with 32K context on a high-memory Mac; on a 24 GiB
GPU start with Unsloth's suggested `UD-IQ4_XS` and leave room for runtime
buffers and KV cache (offload the Engram table if needed). Compare against
Inkling/Splash on the same repository tasks with the same harness, context,
and tool permissions. Measure passing patches, tool round-trip reliability,
wall-clock time and peak memory rather than decode speed alone. Unified Ollama
(`qwen4:35b-a3b`) and LM Studio (`lmstudio-community/Qwen4-35B-A3B-GGUF`) builds
are available in the catalog for 64 GB+ hosts, while Splash remains the
benchmarked Apple Silicon trial path.

## MTPLX on Apple Silicon

1. On **Models → Runtimes → Local Runtime Servers**, install MTPLX. PortOS uses its private environment under `data/tools/mtplx`.
2. Use **Download default checkpoint** or search **Find a checkpoint** for an MTPLX-compatible MTP model. Checkpoints are separate downloads. A community MLX checkpoint needs explicit MTPLX support.
3. Choose the cached checkpoint, **Save configuration**, and start. Alternatively, use the MTPLX checklist under **AI Providers** to install and start with the verified default. An empty cache requires **Download the default model & start MTPLX**.
4. Use **MTPLX (local MTP)** for ordinary API generation or **OpenCode MTPLX** CLI/TUI for CoS coding. PortOS refreshes managed model lists when the server or cache changes. Use **Refresh Models** for an externally started server.

**Idle release** stops PortOS's process after the configured idle window. The next PortOS request loads the saved checkpoint again. Direct clients neither reset that timer nor start the process, so set the window to `0` if they need continuous access. MTPLX starts on demand and **Save PM2 list for reboot** excludes it. An external server appears as **Running (external)** and remains under its operator's control.

**Start with PortOS** (llama.cpp, in the Voice Brain picker) replays the last launch line PortOS started when PortOS boots, independent of the PM2 dump. Each explicit start or alias relaunch saves that line to `settings.localLlm.llama.launch`; tuning sweeps do not. Switching it on while the server is stopped starts it immediately, and switching it off leaves a running server alone. One-click Conversational Gemma setup turns it on.

## llama.cpp on demand on Windows

In **Models → Runtimes → llama-server**, choose a compatible GGUF and start it when needed. On an RTX 3090, Inkling 2 Mini Q4 is the default local recommendation when fleet hosting is off. Use the existing WinGet installation if PortOS detects it. Stop the standalone runtime when you need the GPU back for other work. This does not require Docker or WSL2.

## vLLM on RTX 3090

PortOS no longer ships or provisions the legacy HyperQwen build. For new single-machine setups, use [llama.cpp](#llamacpp-on-demand-on-windows) on demand. Existing Compose projects, images, weights, and provider settings are not removed. This change does not patch an image already installed on a machine.

1. For an already-prepared runtime, use the existing Compose and NVIDIA container environment. On Windows the project and weights should remain in WSL2.
2. PortOS discovers existing projects at `~/qwen-serving` or via `VLLM_QWEN_PROJECT_DIR` (use a readable WSL UNC path on Windows).
3. In a manual checkout, set the following in the project's `.env` so Qwen tool calls return as structured events.

   ```ini
   EXTRA_ARGS=--enable-auto-tool-choice --tool-call-parser qwen3_xml
   ```

4. Use the checklist **Start** after preparing a complete checkpoint. Start uses the serving service without building, pulling or starting Compose dependencies. Stop other GPU workloads first. If WSL2 startup fails on the GPU memory gate, try `GPU_UTIL=0.93` in the project `.env`.
5. Verify model discovery with `curl -H "Authorization: Bearer $VLLM_API_KEY" http://127.0.0.1:18020/v1/models`. Enable **OpenCode vLLM TUI (Qwen3.8-27B)**. Supply the key from the project, refresh models, and use the served ID (seeded as `qwen3.8-27b`). In **Generation Defaults**, set thinking off and temperature near 0.7 for coding.

PortOS checks the project's `models/` or configured `MODELS_DIR`. `VLLM_QWEN_WEIGHTS_DIR` points readiness checks at an alternate host-visible path. The Compose bind mount must also match. If `MODEL` names a Hub repo, mount its cache, set `HF_HUB_OFFLINE=1` and `VERIFY=0`, and keep the selected snapshot under `refs/main`. Leave `DFLASH_TOKENS` at the default for long agent contexts.

## SGLang on Hopper or Blackwell

Install Docker with the NVIDIA Container Toolkit. Create `~/sglang-qwen38` (or set `SGLANG_QWEN_PROJECT_DIR`). On Windows, prepare the project and weights inside the WSL2 distro. PortOS discovers that location when starting. Use `SGLANG_QWEN_WEIGHTS_DIR` for a checkpoint outside the default cache and configure the matching mount.

Save the H200 FP8 example below as `docker-compose.yml`. For Blackwell, use `Qwen/Qwen3.8-27B-NVFP4` as the model path and in the download command. Remove both prefill options and their values (`--chunked-prefill-size` and `--max-prefill-tokens`) to use the runtime defaults. On an RTX 5090, add `"--max-running-requests"` and `"1"` as separate items in the command list. Keep the SGLang tool and reasoning parsers on both architectures.

```yaml
services:
  sglang-qwen38:
    image: lmsysorg/sglang:qwen38-27b
    pull_policy: never
    container_name: sglang-qwen38
    restart: "no"
    ipc: host
    shm_size: "32g"
    ports:
      - "127.0.0.1:18021:18021"
    volumes:
      - ${HF_HOME:-./hf-cache}:/root/.cache/huggingface
    environment:
      - HF_HUB_OFFLINE=1
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: ["gpu"]
    entrypoint: ["sglang"]
    command:
      - "serve"
      - "--trust-remote-code"
      - "--model-path"
      - "Qwen/Qwen3.8-27B-FP8"
      - "--kv-cache-dtype"
      - "fp8_e4m3"
      - "--mem-fraction-static"
      - "0.85"
      - "--attention-backend"
      - "flashinfer"
      - "--chunked-prefill-size"
      - "32768"
      - "--max-prefill-tokens"
      - "32768"
      - "--tool-call-parser"
      - "qwen3_coder"
      - "--reasoning-parser"
      - "qwen3"
      - "--mamba-radix-cache-strategy"
      - "extra_buffer"
      - "--mamba-ssm-dtype"
      - "float32"
      - "--mamba-full-memory-ratio"
      - "1.201"
      - "--host"
      - "127.0.0.1"
      - "--port"
      - "18021"
```

Pull and download once in the project directory. For gated models, set `HF_TOKEN` in the host shell that runs `hf download`. The serving container uses the mounted cache in Hugging Face offline mode. If you already have an SGLang Compose file, update its pull policy and environment to match the example.

```bash
docker pull lmsysorg/sglang:qwen38-27b
HF_HOME=./hf-cache hf download Qwen/Qwen3.8-27B-FP8
docker compose up -d --no-build --pull never
```

The readiness checklist can also start an already prepared project. It checks hardware, Compose and cached weights before starting. Verify `http://127.0.0.1:18021/v1/models`, enable the OpenCode CLI or TUI preset and set thinking off in **Generation Defaults** for coding. Supply a key on the card if the server was configured with `--api-key`. For Claude Code, use the shipped SGLang preset. Keep `ANTHROPIC_BASE_URL` at the server root without `/v1`, and keep `ANTHROPIC_AUTH_TOKEN` non-empty. For a key-protected server, set that environment variable to the key as well as filling the provider card key used by the readiness check. Keep `CLAUDE_CODE_ATTRIBUTION_HEADER=0` for prefix-cache reuse.

## Speculative decoding in llama-server

1. In **Models → Runtimes → llama-server**, select a speculative preset and download its matching base and draft GGUFs. DSpark and DFlash 2 require a build advertising the selected spec type in `llama-server --help` and a compatible draft. Use a supported regular preset if the runtime lacks the required flags.
2. If you start the server manually, match `--spec-type`, `--model` and `--model-draft` to the selected pair. Use a matching `--mmproj` only for vision. The [llama.cpp speculative decoding reference](https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md) covers the flags and drafter-free n-gram modes.
3. Enable the corresponding **OpenCode llama TUI** preset or a direct API provider. The checklist compares the model ID returned by `/v1/models`. Refresh Models after changing the served alias. Choose a context size that leaves enough memory for the drafter and KV cache.

# Local LLM runtimes

Manage servers in **Models → Runtimes** and enable presets in **Models → Providers**. Choose **Configure** to see one runtime’s status and settings. Use **Switch runtime** to move between servers or **All runtimes** to return to the list. Keep these endpoints on loopback. For private fleet inference, see [dedicated host setup](./fleet-llm-host.md).

| Host | Runtime | Default API |
| --- | --- | --- |
| Apple Silicon, macOS 14+ | [MTPLX](#mtplx-on-apple-silicon) native MTP | `http://127.0.0.1:8000/v1` |
| Apple Silicon, macOS 14+ | [Rapid-MLX](#rapid-mlx-on-apple-silicon), operator-started | `http://127.0.0.1:8005/v1` |
| NVIDIA RTX 3090 (24 GB), Windows or Linux | llama.cpp on demand; [existing vLLM](#vllm-on-rtx-3090) remains supported | `http://127.0.0.1:5568/v1` (llama.cpp) |
| NVIDIA H200 or Blackwell, Linux or WSL2 | [SGLang](#sglang-on-hopper-or-blackwell) | `http://127.0.0.1:18021/v1` |
| Hardware supported by llama.cpp | [llama-server](#speculative-decoding-in-llama-server) with compatible base and draft GGUFs | Use the configured runtime port |

## Pick a model by job

| Job | Start with | Why |
| --- | --- | --- |
| Repository work on a supported Apple Silicon Mac | **Inkling 2 Mini via Splash + Claude Code** | PortOS's managed coding setup. Ollama's native MLX build and MTPLX are alternatives. |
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
3. Choose the cached checkpoint, **Save configuration**, and start. Alternatively, use the MTPLX checklist under **Models → Providers** to install and start with the verified default. An empty cache requires **Download the default model & start MTPLX**.
4. Use **MTPLX (local MTP)** for ordinary API generation or **OpenCode MTPLX** CLI/TUI for CoS coding. PortOS refreshes managed model lists when the server or cache changes. Use **Refresh Models** for an externally started server.

**Idle release** stops PortOS's process after the configured idle window. The next PortOS request loads the saved checkpoint again. Direct clients neither reset that timer nor start the process, so set the window to `0` if they need continuous access. MTPLX starts on demand and **Save PM2 list for reboot** excludes it. An external server appears as **Running (external)** and remains under its operator's control.

**Server key.** A web page open in a browser on this machine can reach a loopback
port, so each managed start gives MTPLX a new key with `--api-key-file`. PortOS
sends it from its own calls and the coding tools it launches, only to the port it
started. A program of your own, including MTPLX's browser chat, needs the key in
`data/cache/local-server-keys/mtplx`. MTPLX prints a sign-in link holding the
key, so PortOS removes it from the output before it reaches the server log. The
plain launch, with no key, is used for an `mtplx` without `--api-key-file`, or
when `MTPLX_API_KEY` is already set for PortOS. A running server changes only
after a Stop and Start.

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

PortOS checks the project's `models/` or configured `MODELS_DIR`. `VLLM_QWEN_WEIGHTS_DIR` points readiness checks at an alternate host-visible path. Set it as described in [Change a Server Setting](../TROUBLESHOOTING.md#change-a-server-setting). The Compose bind mount must also match. If `MODEL` names a Hub repo, mount its cache, set `HF_HUB_OFFLINE=1` and `VERIFY=0`, and keep the selected snapshot under `refs/main`.

## SGLang on Hopper or Blackwell

Install Docker with the NVIDIA Container Toolkit. Create `~/sglang-qwen38` (or set `SGLANG_QWEN_PROJECT_DIR`). On Windows, prepare the project and weights inside the WSL2 distro. PortOS discovers that location when starting. Use `SGLANG_QWEN_WEIGHTS_DIR` for a checkpoint outside the default cache ([Change a Server Setting](../TROUBLESHOOTING.md#change-a-server-setting)) and configure the matching mount.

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
      - "0.0.0.0"
      - "--port"
      - "18021"
```

The server listens on `0.0.0.0` inside the container so that the published port can reach it. It stays private to this machine because Docker publishes that port on `127.0.0.1` only.

Pull and download once in the project directory. For gated models, set `HF_TOKEN` in the host shell that runs `hf download`. The serving container uses the mounted cache in Hugging Face offline mode. If you already have an SGLang Compose file, update its pull policy and environment to match the example, and change its `--host` value to `0.0.0.0`.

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


## Slotstream on Apple Silicon
Slotstream streams MoE expert weights from SSD. Open **Models → Runtimes → Local Runtime Servers** on an Apple Silicon Mac, then **Install** Slotstream. PortOS installs its pinned executable separately from checkpoints.

1. Under **Slotstream (SSD-streaming MoE)**, select **Add a checkpoint**. Review its disk estimate, choose **Download checkpoint**, and wait for verification. An interrupted transfer can resume on the next attempt.
2. Choose the cached checkpoint and check the memory plan before starting. Save a checkpoint, port and optional memory cap with **Save configuration**. `SLOTSTREAM_MODEL_DIR` overrides the default `~/.slotstream/models` location ([Change a Server Setting](../TROUBLESHOOTING.md#change-a-server-setting)).
3. Press **Start Slotstream** or let a PortOS request start it with the saved options. Starting requires a cached checkpoint. The default endpoint is `http://127.0.0.1:5564/v1`. Port 11434 is reserved for Ollama.
4. Enable the **Slotstream (SSD-streaming MoE)** API preset under **Models → Providers** for supported text generation tasks. Use the checkpoint actually loaded. CoS coding requires a separate tool-capable harness.

Set **Idle release** to free memory after the configured window. Only traffic routed through PortOS resets the timer or starts an idle process. Set it to `0` for a process serving direct clients. **Save PM2 list for reboot** omits Slotstream so boot leaves its memory available. Run `npm run pm2:logs -- portos-slotstream` on the host to inspect startup.

To remove the PortOS-installed executable, stop Slotstream and choose **Uninstall**. Cached weights and saved options remain for reinstall.


## oMLX on Apple Silicon
In **Models → Runtimes → oMLX**, select **Install** to download
[oMLX 0.8.5](https://github.com/jundot/omlx/releases/tag/v0.8.5). Use **Start**
and **Stop** to manage the private, loopback-only server. Stop it before
selecting **Update**. **Uninstall** stops the managed server and removes its
app bundles. Models, settings, SSD cache and provider presets stay available
for reinstall.

PortOS uses the release's checksum-pinned and developer-signed macOS 15 or
26/27 app bundle and its embedded headless CLI. It does not run pip, Homebrew,
or a remote shell installer. The checked macOS 26/27 bundle ships FastAPI
0.165.1 and OpenTelemetry API 1.45.3; letting pip independently resolve the
OpenTelemetry API can make FastAPI fail even at `/health`. PortOS checks
`/health` with isolated, empty state before it selects the new bundle, so a
bad dependency combination leaves the previous selected release intact.

### Ajax 9B
Under **Models**, **Download** fetches one of two reviewed builds of
[Ajax 9B](https://huggingface.co/pewdsiepie/Ajax-9B), a Qwen3.5 9B tuned for web
research and tool-using agents: 4-bit (8.4 GB) or 8-bit (11.3 GB). Both are
Apache-2.0, have a 262K context and had their refusals removed by the
publisher. PortOS pins the revision, verifies each weight file, resumes an
interrupted transfer and moves the model into oMLX only when it is complete.
oMLX looks for models when it starts, so stop and start it after a download.
Stop it before **Remove**. A folder of your own with the same name is left
unchanged, and PortOS asks you to rename it before it downloads that build.

Ajax needs its separate adapter on every request, which is why it runs here:
Splash has no support for the Qwen3.5 9B architecture, and Ollama and LM Studio do
not apply the adapter. Before each start PortOS records the adapter and the
draft head in `state/model_settings.json`, and keeps any other setting saved
there, including a draft head that you turned off. The published draft head uses
a different scale for its norms than the rest of the checkpoint, which makes
oMLX reject most of its drafts, so PortOS converts that one file after download.

To use it, enable **oMLX (local)**, **OpenCode · oMLX (local)** or **OpenCode ·
oMLX TUI (local)** under **Models → Providers** and choose the build. Both
builds are also listed in the coding benchmark. Ajax thinks by default, and can
think at length about small questions.

### Other models
The OpenAI-compatible endpoint is `http://127.0.0.1:8003/v1`. Place each other
complete MLX model in its own subdirectory of
`data/cache/runtimes/omlx/state/models`; the bundled oMLX dashboard (loopback
port 8003, on the same host) can also manage models. PortOS does not download
a model when it installs or starts oMLX. The engine's settings and SSD cache live in the same
stable `state` directory, outside its versioned app bundle. Updating only
changes which installed bundle is selected; it does not copy or delete the
models, cache or settings. Compatibility with a previously computed prefix
still depends on the model, engine and settings.

oMLX trusts every caller on this machine, and a web page open in a browser here
is one. On **Start**, PortOS therefore removes the `*` default from
`server.cors_origins` in `state/settings.json`, adds a generated `auth.api_key`
if none is set, and makes inference require it. PortOS sends the key from its own
calls and from the coding tools it launches, only to this managed server. The
dashboard asks for the same key, and a program of your own needs it too. An
origin list or a key that you set yourself is kept. A server started by an older
PortOS keeps its earlier settings until you stop and start it.


## Rapid-MLX on Apple Silicon
[Rapid-MLX](https://github.com/raullenchai/Rapid-MLX) is an operator-started
MLX server. PortOS never installs, starts or updates it. Install it with
`pip install rapid-mlx` (Python 3.12+) or
`brew install raullenchai/rapid-mlx/rapid-mlx`, then run it in its own
terminal (it stays in the foreground):

```bash
RAPID_MLX_TELEMETRY=0 DO_NOT_TRACK=1 RAPID_MLX_DISABLE_VERSION_CHECK=1 \
  rapid-mlx --no-telemetry --disable-version-check \
  serve qwen3.5-4b-4bit --host 127.0.0.1 --port 8005
```

- **Port.** Always pass `--port 8005`. Rapid-MLX's own default is the first
  free port in 8000–8009, which would collide with MTPLX on `:8000` or the
  managed Splash, mkserve and oMLX ports.
- **Loopback only.** Keep `--host 127.0.0.1` (its default). Never bind a
  wider host or expose it with `rapid-mlx share`, which publishes the
  server through a public tunnel.
- **Telemetry and update checks.** Official builds send anonymous usage
  telemetry and check for CLI updates by default. The environment variables
  and flags above turn both off for that run; `rapid-mlx telemetry` manages
  the saved preference.

Rapid-MLX then appears in **Models → Playground** and **Models →
Performance**, which read `GET /v1/models` at `http://127.0.0.1:8005/v1`. For
other features, add an OpenAI-compatible provider pointing there and use a
served model ID from that list. The server downloads the named model on first
start; `rapid-mlx models` lists the available aliases.

## Splash: local Inkling, Qwen4, or Muse Glimmer (opt-in)
Manage upgrades in **Settings → Software → Local AI** or **Models → Runtimes**. Stop Splash before applying an update and start it again afterward. The model cache and selections are preserved. New launches keep an SSD prefix cache under the existing managed home; prior temporary sessions cannot restore across restart.

Splash is a separate Apple Silicon inference server, not an Ollama or MTPLX option. PortOS manages a private, verified [Splash 1.9.0](https://github.com/incoai/splash/releases/tag/1.9.0) install on macOS 26.4+ with Apple M3 or newer.

1. On the Mac running PortOS, open **Models → Runtimes → Splash → Configure**. Pick a **Splash model**: the default Inkling 2 Mini (about 17 GB, Apache-2.0), Qwen4-35B-A3B UD-Q4_K_M (about 36 GB, Apache-2.0), or Muse Glimmer 1.5 30B INT4 (about 23 GB for the weights, vision projector and DFlash2 assistant; Apache-2.0). Each built-in choice pins a Hugging Face revision in `server/lib/splashRuntime.js`. The primary can also [reuse a local Ollama GGUF](#reuse-a-local-ollama-gguf). Choose **Install**. PortOS downloads the pinned runtime, the chosen GGUF and the DFlash drafter Splash pairs with it. Allow additional disk space for the prepared cache. No Homebrew or terminal command is needed.
2. Choose **Start** to load the chosen, already prepared model (with vision enabled). The server binds only to loopback on port 8001 and announces `inkling2-mini`, `qwen4-35b-a3b` or `muse-glimmer-1.5-30b` for the chosen model. To try another model, stop Splash, pick it and choose **Prepare**. Preparing a second model keeps the first one's cache, so you can switch between them without another full download. **Models → Performance** and coding trials can compare runs made before and after a switch. To keep Inkling running in Splash while testing Glimmer, use the optional companion below or use Glimmer through Ollama. The status verifies readiness and model identity without making a generation request. Port 8000 remains available to other runtimes.
3. In **Models → Providers**, enable and select **OpenCode · Splash (local)** or **Claude Code · Splash (local)**. Both reach the same server. OpenCode uses the OpenAI-compatible `/v1` root and declares a local auxiliary model; Claude Code uses the Anthropic-compatible server root. All three presets ship disabled. On the first successful managed start, PortOS automatically enables the built-in **Splash (local)** Direct API preset if it still points to the local Splash endpoint and offers Inkling 2 Mini. You can disable it again in Providers. The OpenCode and Claude Code presets require manual enablement. Persistent Mind keeps its existing configuration.
4. Choose **Stop** to free memory. Stop custom instances before updating the shared installation. **Update** preserves cached weights and restarts the managed primary and companion if they were running. Other models may need preparation again after an update. If another application is already listening on port 8001, PortOS will not replace or stop it. A compatible manually started Splash server at that port remains usable.

Splash uses `reasoning_content` for the OpenAI-compatible tool loop, not the Ollama-specific `reasoning` field. Claude Code uses its native structured thinking blocks. PortOS tested OpenCode 1.x. The vendor launcher uses standalone mode for OpenCode 2; the PortOS preset does not select that mode. On the managed local endpoint, the Claude Code and OpenCode presets follow the running Splash window at launch by default. They fall back to 65,536 tokens when the server does not report a window. OpenCode follows the Splash launcher’s response allowance: up to 32,768 tokens or a quarter of the effective window, whichever is smaller. Claude Code has a separate output setting. Existing explicit preset pins and non-default legacy limits are preserved. In **Models → Providers → Edit → Generation**, choose **Follow Splash runtime** to clear a pin, or pick a size for only that preset. The Claude environment tab previews the value PortOS generates at launch instead of offering another editor for it. Actual speed, useful context and time to a passing patch depend on weights, memory, and workload.

The **Splash SSD cache quota** controls primary Splash's persistent KV and state checkpoints, not model weights or conversation history. Automatic leaves Splash's own space-aware quota in place; choose a larger quota if the SSD cache fills and there is enough free space. Changes take effect on the next start, and the companion retains its own automatic quota. Existing checkpoints are not deleted by saving the setting.

The Splash card shows two different limits. **Splash context window** is the requested limit for the next start. With no saved limit, the default depends on the Mac's unified memory. It is 64K below 48 GB, 256K from 48 GB, 512K from 64 GB, and 1M from 128 GB. With Splash stopped, choose 64K, 128K, 256K, 512K, or 1M; saving does not restart or reconfigure a running engine. **Currently serving** is the limit advertised by the running engine at `/v1/models`, when present. The two can differ. [Splash documents](https://github.com/incoai/splash/blob/1.9.0/docs/server.md#memory-and-context) limits of 1,010,000 tokens for Inkling 2 and 1,048,576 for Qwen4-35B-A3B, not a guarantee that 1M will run well on every Mac. Bigger windows can need substantially more free memory or SSD space. Start with a smaller window and increase as needed. After a restart, new launches that follow Splash use the newly reported window. A pinned preset keeps its chosen value.

The runtime card shows live model preparation progress. Choose **Cancel** to
stop an install or update, or **View server logs** to see recent output from
the PortOS-managed Splash process. Measure Splash on **Models → Performance**.

### Save a Splash preset

Choose **Save as preset** on the primary, Glimmer or a custom instance. PortOS fills in the instance and its configured model. Choose a compatible harness and method, give the preset a name, then choose **Save preset**. The link on the card opens the saved preset.

You can also start from **Models → Providers → Add Preset**. Pick a harness and method, then look under **Splash instances** in **Service**. The port distinguishes instances with similar names. **CLI** runs background tasks, **TUI** opens an interactive terminal and **CLI + TUI** creates both modes with shared settings. **Direct API** uses HTTP. A saved preset can be configured while the instance is stopped. Start the instance before running it. Saving does not start a model.

### Keep Inkling and Glimmer loaded separately

Open **Models → Runtimes → Splash → Configure** to see the primary instance, the built-in Glimmer companion and any custom instances together. Each has its own endpoint and controls. The companion uses the shared installation and a fixed configuration on port 8004. Existing companion links open this page.

On supported Macs with at least 96 GiB of unified memory, install the current managed Splash release. Prepare Glimmer, start the companion, and enable **OpenCode · Splash Glimmer companion** under Providers. It runs Glimmer on a second loopback port at 128K context with a 44 GiB Metal memory cap and Neural Engine off so it does not contend for the primary's Neural Engine split. It does not start at boot, modify the primary preset, or take over an occupied port. Stop the companion and custom instances before uninstalling the shared Splash bundle.

The two processes still share memory and GPU bandwidth. Try one writer and a bounded second-pass reviewer before running two coding jobs at once. The companion's cap is not a host-wide memory reservation.

### Reuse a local Ollama GGUF

Both **Splash model** on the primary and **Custom instances → Add instance** list installed single-file GGUF candidates, including a separate GGUF vision projector when present. Stop the primary to change its selection, then choose **Prepare local GGUF** if needed. For a custom instance choose a memory budget and **Save instance → Prepare model**. The two paths share preparation for the same files and release. Choose **Start** on the desired instance. If startup fails, open **View server logs** on that instance.
Preparation verifies the content-addressed blobs and runs Splash's offline local-model preparation.
The reviewed model from the same family must already have a compatible drafter cached;
not every GGUF is supported. No Ollama templates, adapters, or model code are imported.
PortOS links the original weights instead of downloading a second copy. If the source is
removed or replaced, reselect and prepare the model before restarting.
A successful compatibility check is not a malware or model-behavior certification. Only
use independently trusted weights and isolate community-modified models from credentials
and privileged tools. The existing primary model and other instances are not restarted.

### Removing the runtime

In **Models → Runtimes**, stop Splash and choose **Uninstall** to remove the
PortOS-installed release. The private model cache and provider presets stay
available for reinstall. An external Splash installation is not changed.
The same control is available for the PortOS-installed mkserve release; its
downloaded checkpoint is also kept.


## mkserve (optional local Inkling engine)
On a supported Mac, open **Models → Runtimes → mkserve**. Click **Install** to
install the runtime and fetch about 19 GiB of model weights, and **Start** after
the install finishes. **Stop** releases the model's memory. These actions do not
use Homebrew or need Python, Xcode, or a terminal. PortOS manages this engine only
on a native Apple M5 Max host with macOS 26 or later and 36 GiB or more of unified
memory. That is the chip tested by the upstream engine; other backends are
available for other machines.

Start uses the verified local checkpoint without downloads. The service listens
only on `127.0.0.1:8002`, with a 32,768-token context and one active sequence.
It serves text through the OpenAI-compatible API (`/v1`) and Anthropic Messages
API (`/v1/messages`). Its fixed model ID is `thinkingmachines/Inkling-2-Mini`.
It is opt-in: installing it does not change another provider or runtime's
settings or launch a model automatically. PortOS will not stop or replace a
listener it did not start.

Each **Start** generates a new `--api-key`, because a web page open in a browser
on this machine can reach a loopback port. PortOS sends the key from its own
calls and from the coding tools it launches, only to this managed server. A
program of your own can read it from `data/cache/local-server-keys/mkserve`
(owner-only) while the server runs. A server started by an older PortOS keeps
running without a key until you stop and start it.

**Update** installs the newer pinned bundle when PortOS ships one. Stop a running
managed mkserve before updating. The update reuses the verified checkpoint if the
model revision has not changed; a failed update does not activate a partial
installation. Once the new bundle is active, PortOS removes the superseded
managed bundle and any checkpoint it replaced. The runtime card shows checkpoint
bytes and percent as the download runs. Choose **Cancel** to stop an install or
update. Retrying resumes the interrupted checkpoint download when possible.
If mkserve exits with an engine error, **Repair** clears and rebuilds the
current engine cache using the local checkpoint.

An operator can separately opt in under **Chief of Staff → Mind → Tools → Allow Mind to
repair the local mkserve engine cache**. The Mind needs PortOS reads, CoS Execute
mode, and an enabled Development Maintainer role scoped to PortOS. The grant is
off by default and applies only to self-directed wakes. This narrower action
restores damaged files in an existing engine workspace for the exact supported
pin. It needs an owned, stopped/errored process entry and a free mkserve port. The
normal **Stop** action removes that process entry, so Mind will not repair after
that action; use the runtime card's manual repair flow instead.
It preserves the old workspace and keeps a disk receipt under
`portos-mind-engine-repair` inside that bundle's local runtime directory. A
different pin, missing workspace, mismatched source, or prior ambiguous repair
needs operator attention. It does not run an installer or the engine, download,
upgrade, or start the runtime; repaired cache bytes do not prove the model can
serve requests.

Checkpoint downloads honour `HTTPS_PROXY` and fall back to `ALL_PROXY`,
including SOCKS5 and SOCKS5h URLs. SOCKS5 resolves artifact hosts locally,
while SOCKS5h resolves them through the proxy. Configure exceptions with
`NO_PROXY`. Use `CURL_CA_BUNDLE` (or `SSL_CERT_FILE`) for an explicit PEM
bundle and `SSL_CERT_DIR` for directories of PEM certificates, including
OpenSSL hash-named entries. Directory certificates extend the explicit bundle
when present and the normal Node trust store otherwise.

The build and checkpoint are reproducible caches under `data/cache/mkserve`,
excluded from PortOS backups. The engine is pinned to the reviewed upstream
[megakernel-zoo commit](https://github.com/dangxingyu/megakernel-zoo/tree/95e315c808a7d935c10ef924a8fc0d901bfc3b89).
The [model files](https://huggingface.co/thinkingmachines/Inkling-2-Mini/tree/c9d028302cd0f035fdf8e7e91f089a4ce94d2195)
are verified against pinned SHA-256 digests, including the DSpark draft head.

Use **View server logs** on the runtime card to see recent output from the
PortOS-managed mkserve process. Measure mkserve on **Models → Performance**.


## Claude Ollama
**Claude Ollama** lets a user whose only LLM is **Ollama / LM Studio** run
file-writing **CoS agent tasks** — create/edit files, run tests, ship a PR — by
running the **Claude Code harness on top of a local model**. It ships in two
variants:

- **Claude Ollama (local model)** — a `cli` provider (`claude --print`), headless.
- **Claude Ollama TUI (local model)** — a `tui` provider
  (`claude --dangerously-skip-permissions`), the interactive harness CoS agents
  drive in TUI mode.

> **This is a preset example.** Claude Ollama is what the composed model
> calls `claude.cli@ollama` / `claude.tui@ollama`: the Claude Code **harness**
> pointed at the Ollama **service** instance. The shipped records below are
> **presets** of that pair, derived from the Ollama service where the boot
> backfill can prove it, so editing the service's endpoint reaches both. Any
> other enabled harness × service pair is composed the same way — see
> [AI_PROVIDERS.md](../AI_PROVIDERS.md). The rest of this page still describes
> how the pair works and how to set it up.

### Why a special provider?

PortOS has two provider classes:

- **`cli` / `tui`** (claude, codex, agy) — spawned as a child process in the agent
  worktree. The CLI owns the Read/Write/Edit/Bash **tool harness**, so it can write
  files. CoS agent tasks run only on these.
- **`api`** (Ollama, LM Studio, NVIDIA NIM) — an HTTP request that returns **plain
  text**. No harness, no file writes. Great for planning/vision/ask, but a task that
  needs to edit files produces a transcript and writes nothing.

Claude Code's harness is **independent of which model serves tokens**. Point the
`claude` CLI at a local model via `ANTHROPIC_BASE_URL` and you keep the *entire*
file-editing harness while Ollama does the generation. **Claude Ollama** is exactly
that: a `claude` CLI/TUI provider whose `envVars` route Claude Code to your Ollama
daemon, with its model list pulled live from Ollama.

### Setup

1. **Install the `claude` CLI on the PortOS host** — `npm i -g @anthropic-ai/claude-code`
   (the harness runs locally; only token generation is remote).
2. **Run Ollama ≥ 0.14** (locally or on a remote box) — it natively serves the
   Anthropic Messages API, so no proxy is needed. (LM Studio / vLLM / older Ollama:
   put **LiteLLM** in front to translate Anthropic ↔ OpenAI.)
3. **Pick a variant** — after `./update.sh` (or a server restart), both
   **Claude Ollama (local model)** (CLI) and **Claude Ollama TUI (local model)**
   appear on **Models → Providers**, disabled by default. Enable the one you
   want. Edit `ANTHROPIC_BASE_URL` if your Ollama isn't on `localhost:11434`
   (e.g. `http://<remote-host>:11434`).
4. **Refresh models** — hit the provider's **Refresh Models** button. PortOS pulls the
   installed Ollama models and **keeps only the tool-use-capable ones** (the harness
   depends on reliable tool-calling), then pick a default. This works for both the CLI
   and TUI variant.
5. **Run a task** — set Claude Ollama as the active provider (or pin it per task) and
   create a CoS agent task. It now writes files and ships a PR backed by your local model.

Both providers are `enabled: false` by default — adopting them doesn't change your
active provider until you choose one.

### Coding-task restrictions

- The **task form only offers coding providers** (CLI/TUI). Raw Ollama / LM Studio /
  kimi (`api`) providers are not file-writing runners and are excluded. If your only
  enabled providers are `api`-type, the form shows an advisory pointing you here.
- A server-side guard in `agentProviderResolution` rejects an `api` provider that
  reaches the spawn path (via a task pin or the fallback chain) with a clear error,
  rather than spawning a child process that can't write files.
- Claude Ollama's model list is filtered to **tool-use-capable** models (Qwen 2.5/3,
  Llama 3.1+, Mistral/Mixtral, Cohere Command, GLM-4, Granite 3, gpt-oss, Hermes, …).

### ⚠️ Tool-use caveat

Small generic models (Mistral 7B, base Llama, Phi) **"run" but fail ~35–85% of tool
calls** and silently stop editing files mid-task. Use a tool-capable model and treat
**Q4_K_M** as the practical quant floor. The model-list filter steers you toward
reliable families, but a model that *reports* the `tools` capability can still be weak
in practice — prefer ≥7B instruction-tuned models from the families above.

See [docs/examples/claude-code-ollama-settings.json](../examples/claude-code-ollama-settings.json)
for the equivalent global `~/.claude/settings.json` approach.

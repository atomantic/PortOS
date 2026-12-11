# Pipeline voice-over QC shadow study

[Issue #22500](https://github.com/atomantic/PortOS/issues/22500) compares blind Whisper script matching with a native-audio verifier on synthetic rendered WAVs. Keep Whisper authoritative. The local Gemma configuration missed all four planted defects, including one that Whisper also missed.

## Reproduce the study

Run this only against dedicated, trusted local inference processes. The runner takes explicit loopback ports and a model alias, rejects redirects, and uses no API credentials. It generates its own synthetic WAVs locally with eSpeak and FFmpeg. There is no cloud route or provider fallback. Ordinary renders never run the study.

The run below used llama.cpp 1.1.1 (build 12977, commit `1579b0254`), Whisper `base.en`, eSpeak NG 1.52.0 and FFmpeg 9.1. Use the Q4_0 weights and Q8_0 multimodal projector at the [GGUF revision used in this study](https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/tree/2a8538c2e2d4687953a86c422c7c623cfd022880). Google documents [Gemma audio input with llama.cpp](https://github.com/google-gemma/docs/blob/main/docs/deployment/llamacpp.md).

Start the two services in separate terminals on free ports.

```sh
llama-server --host 127.0.0.1 --port 18082 --alias gemma-4-e2b-q4 \
  --model gemma-4-E2B-it-Q4_0.gguf --mmproj mmproj-gemma-4-E2B-it-Q8_0.gguf \
  --reasoning on --reasoning-budget 0 --parallel 1 --ctx-size 2048
```

```sh
whisper-server --host 127.0.0.1 --port 18083 --model ~/.portos/voice/models/ggml-base.en.bin
```

From the repository root, run the comparison after both services are ready.

```sh
PORTOS_SHARED_SIDECARS=1 NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 \
  node scripts/voice-over-qc-shadow.js --native-port 18082 --whisper-port 18083 \
  --model gemma-4-e2b-q4
```

The runner checks the llama.cpp audio capability in `/props` and the selected alias in `/v1/models`. It then calls that alias at `/v1/chat/completions` with and without a synthetic WAV using the same prompt. The run used 16 prompt tokens for text alone and 43 with the WAV, confirming that the endpoint processed the audio input before scoring.

For each sample, the runner sends the same WAV to the existing Pipeline QC function and to the shadow verifier. The Whisper decoder prompt is empty, and the existing comparison uses the script locally. The verifier receives only the WAV and a fixed rubric for silence, intrusive noise, garbled pronunciation and unusual pacing. Its output goes to the study report. Completed ratings, uncertainty and unverified calls are reported separately. An unverified call gives the script a nonzero exit status.

## Results

One run on Apple Silicon. Timings are elapsed milliseconds for each QC call after model load. The experiment incurred **$0 in provider charges**. Local electricity and hardware costs were outside the measurement.

| WAV | Planted defect | Whisper verdict (similarity) | Whisper ms | Gemma outcome | Gemma ms |
| --- | --- | --- | ---: | --- | ---: |
| Clean | None | Matched (1.000) | 54 | All four defects rated absent | 1068 |
| Mispronounced | Altered phonemes in “lantern” | Mismatch (0.500) | 69 | Missed pronunciation | 689 |
| Silent | Zero PCM | Mismatch (0.000) | 36 | Missed silence | 674 |
| Noisy | Seeded white noise mixed with clean speech | Mismatch (0.286) | 77 | Missed noise | 671 |
| Rushed | 315 words/minute synthesis setting versus 155 for clean | Matched (1.000) | 47 | Missed delivery | 664 |

Whisper caught three of four defects as script mismatches and passed the clean control. It also passed the rushed read because the recognized words matched. Gemma rated every defect absent on all five clips. It missed four of four planted defects and produced zero false positives. Median latency was 54 ms for Whisper and 674 ms for Gemma. In an exploratory run without the zero reasoning budget, Gemma returned four uncertain ratings on three clips and stopped at the output limit on two.

The study uses one sentence, one synthetic voice and one quantized model, so it only establishes results for this setup. The evidence favors keeping blind Whisper and script comparison as the delivery check. Captions, timed lyrics, live voice and commands, and full transcripts continue to use their existing paths.

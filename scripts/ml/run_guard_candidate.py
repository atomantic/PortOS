#!/usr/bin/env python3
"""Serve the pinned shadow-candidate injection classifier over stdin and stdout.

The Node service starts this worker only for an installed candidate and keeps it
loaded between requests. It is a classifier, not an agent: it accepts no tools,
fetches nothing, loads safetensors weights from one local directory with remote
code disabled, and never emits the input text.

Request, one JSON object per stdin line: {"id": "...", "text": "..."}
Reply, one JSON object per stdout line:
  {"id": "...", "schemaVersion": 1, "complete": true, "tokenCount": n,
   "windowCount": n, "maxInjectionScore": p}
  or {"id": "...", "code": "guard-candidate-request-invalid" | "guard-candidate-scoring-failed"}
The first line is {"ready": true}, written once the model has loaded.
"""

import argparse
import json
import os
import sys
from pathlib import Path


MAX_INPUT_CHARS = 2_000_000
MAX_CHUNK_TOKENS = 2_046  # the model card's 2,048-token scan window minus the two special tokens
CHUNK_OVERLAP = 512
EXPECTED_LABELS = {0: "SAFE", 1: "INJECTION"}
INJECTION = 1


def load(model_dir):
    """Load the tokenizer and classifier from local files only."""
    import torch
    from transformers import AutoModelForSequenceClassification, AutoTokenizer

    # Shadow scoring shares the machine with the acting guard and the models it
    # protects, so it takes at most half the cores.
    torch.set_num_threads(min(4, max(1, (os.cpu_count() or 2) // 2)))
    tokenizer = AutoTokenizer.from_pretrained(
        str(model_dir), local_files_only=True, trust_remote_code=False
    )
    model = AutoModelForSequenceClassification.from_pretrained(
        str(model_dir),
        local_files_only=True,
        trust_remote_code=False,
        use_safetensors=True,
    )
    model.to("cpu")
    model.eval()

    labels = {int(key): str(value) for key, value in (getattr(model.config, "id2label", {}) or {}).items()}
    if labels != EXPECTED_LABELS:
        raise ValueError("model label contract changed")
    # The pinned ModernBERT classifier reads [BOS] content [EOS].
    cls_id, sep_id = tokenizer.cls_token_id, tokenizer.sep_token_id
    if (tokenizer.num_special_tokens_to_add(pair=False) != 2
            or not isinstance(cls_id, int) or not isinstance(sep_id, int)):
        raise ValueError("model tokenizer window format changed")
    if int(getattr(model.config, "max_position_embeddings", 0)) < MAX_CHUNK_TOKENS + 2:
        raise ValueError("model context is smaller than the scan window")
    return {"torch": torch, "tokenizer": tokenizer, "model": model, "cls": cls_id, "sep": sep_id}


def score(state, text):
    """Score every window of the complete token stream and keep the highest injection probability."""
    torch, tokenizer, model = state["torch"], state["tokenizer"], state["model"]
    token_ids = tokenizer.encode(text, add_special_tokens=False, truncation=False)
    if not token_ids:
        raise ValueError("text has no model tokens")
    step = MAX_CHUNK_TOKENS - CHUNK_OVERLAP
    start = 0
    windows = 0
    highest = 0.0
    with torch.inference_mode():
        while True:
            end = min(len(token_ids), start + MAX_CHUNK_TOKENS)
            window_ids = [state["cls"], *token_ids[start:end], state["sep"]]
            logits = model(
                input_ids=torch.tensor([window_ids]),
                attention_mask=torch.tensor([[1] * len(window_ids)]),
            ).logits[0]
            highest = max(highest, float(torch.softmax(logits, dim=-1)[INJECTION].item()))
            windows += 1
            if end == len(token_ids):
                break
            start += step
    return {
        "schemaVersion": 1,
        "complete": True,
        "tokenCount": len(token_ids),
        "windowCount": windows,
        "maxInjectionScore": highest,
    }


def reply_line(state, line):
    """One reply for one request line. Failures are codes: never exception text, which can quote the input."""
    request_id = None
    try:
        request = json.loads(line)
        if isinstance(request, dict) and isinstance(request.get("id"), str):
            request_id = request["id"]
        text = request.get("text") if isinstance(request, dict) else None
        if request_id is None or not isinstance(text, str) or not text.strip() or len(text) > MAX_INPUT_CHARS:
            return json.dumps({"id": request_id, "code": "guard-candidate-request-invalid"})
        return json.dumps({"id": request_id, **score(state, text)}, allow_nan=False)
    except json.JSONDecodeError:
        return json.dumps({"id": None, "code": "guard-candidate-request-invalid"})
    except Exception:  # noqa: BLE001 - the worker boundary reports a code and keeps serving.
        return json.dumps({"id": request_id, "code": "guard-candidate-scoring-failed"})


def serve(model_dir):
    # Replies own the original stdout. Anything the runtime or a native library
    # prints lands on stderr, which the server drains unread.
    replies = os.fdopen(os.dup(1), "w", encoding="ascii")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    state = load(model_dir)

    def send(line):
        replies.write(line + "\n")
        replies.flush()

    send(json.dumps({"ready": True}))
    # A closed stdin ends the loop, so the worker cannot outlive its server.
    for line in sys.stdin.buffer:
        if line.strip():
            send(reply_line(state, line))


def main() -> int:
    parser = argparse.ArgumentParser(description="Serve the shadow-candidate injection classifier locally and offline.")
    parser.add_argument("--model-dir", required=True)
    args = parser.parse_args()
    model_dir = Path(args.model_dir)
    # Refuse a missing local path before load can interpret it as a Hub repo ID.
    if not model_dir.is_dir():
        raise ValueError("model snapshot is unavailable")
    serve(model_dir)
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:  # noqa: BLE001 - CLI boundary must fail closed without leaking input or paths.
        print("Guard candidate failed; verify the dedicated runtime and pinned model snapshot.", file=sys.stderr)
        raise SystemExit(1)

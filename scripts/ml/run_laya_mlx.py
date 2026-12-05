"""PortOS's narrow Laya-MLX bridge. Scoring is offline; only setup downloads.

The upstream package owns inference and formatting. No upstream code is vendored.
`serve` keeps one loaded model for many requests: one JSON request per stdin line,
one JSON reply per stdout line. There is no port and no file, and a premise never
appears in argv, a log line or a reply.
"""
import contextlib
import json
import os
from pathlib import Path
import sys

# Upstream clips each option to this many tokens, and shortens every option further
# once the options leave the question fewer than MIN_QUESTION_TOKENS of its budget.
OPTION_TOKENS = 48
MIN_QUESTION_TOKENS = 16
TOO_LONG = {"code": "laya-context-too-long"}


def tokens(agent, text):
    return agent.tok(text.replace(agent.tok.mask_token, " "), add_special_tokens=False)["input_ids"]


def fits(agent, state_tokens, question):
    """Whether upstream would score this question without truncating any part of it.

    Upstream silently truncates options, the question and the state to its token
    budget. A decision about part of an input is misleading, so those are refused.
    """
    from laya_mlx.common import build_prefix, render_options

    internal = agent._to_internal(question)
    head_max_len = agent.cfg.get("head_max_len", 192)
    option_tokens = 0
    for option in render_options(internal):
        length = len(tokens(agent, " " + option))
        if length > OPTION_TOKENS:
            return False
        option_tokens += length + 1
    if head_max_len - option_tokens < MIN_QUESTION_TOKENS:
        return False
    prefix, _ = build_prefix(agent.tok, internal, 1_000_000)
    return len(prefix) <= head_max_len and len(prefix) + state_tokens + 1 <= agent.cfg.get("max_len", 512)


def answer(agent, request):
    """Answer every question about one premise in a single predict call.

    A question that does not fit is refused alone; the others are still answered.
    """
    from laya_mlx.common import serialize_state

    premise = request["premise"]
    state_tokens = len(tokens(agent, serialize_state(premise)))
    questions = {
        entry["id"]: {"type": "choice", "instructions": entry["instructions"], "criteria": entry["options"]}
        for entry in request["questions"]
    }
    accepted = {key: question for key, question in questions.items() if fits(agent, state_tokens, question)}
    answers = {key: TOO_LONG for key in questions if key not in accepted}
    if accepted:
        answers.update(agent.predict(premise, accepted)["answers"])
    return {"answers": answers}


def is_valid(request):
    if not isinstance(request, dict) or not isinstance(request.get("id"), str):
        return False
    premise, questions = request.get("premise"), request.get("questions")
    if not isinstance(premise, str) or not premise.strip() or not isinstance(questions, list) or not questions:
        return False
    for entry in questions:
        if not isinstance(entry, dict) or not isinstance(entry.get("id"), str) or not isinstance(entry.get("instructions"), str):
            return False
        options = entry.get("options")
        if not isinstance(options, list) or len(options) < 2 or not all(isinstance(option, str) for option in options):
            return False
        if len(set(options)) != len(options):
            return False
    return len({entry["id"] for entry in questions}) == len(questions)


def reply_line(agent, line):
    """One reply for one request line. Failures are codes: never exception text, which can quote the premise."""
    request_id = None
    try:
        request = json.loads(line)
        if isinstance(request, dict) and isinstance(request.get("id"), str):
            request_id = request["id"]
        if not is_valid(request):
            return json.dumps({"id": request_id, "code": "laya-request-invalid"})
        return json.dumps({"id": request_id, **answer(agent, request)}, allow_nan=False)
    except json.JSONDecodeError:
        return json.dumps({"id": None, "code": "laya-request-invalid"})
    except Exception:
        return json.dumps({"id": request_id, "code": "laya-scoring-failed"})


def serve(model_dir):
    # Replies own the original stdout. Anything the runtime or a native library
    # prints lands on stderr, which the server drains unread.
    replies = os.fdopen(os.dup(1), "w", encoding="ascii")
    os.dup2(2, 1)
    sys.stdout = sys.stderr
    import laya_mlx

    agent = laya_mlx.load(model_dir, dtype="float16")

    def send(line):
        replies.write(line + "\n")
        replies.flush()

    send(json.dumps({"ready": True}))
    # A closed stdin ends the loop, so the worker cannot outlive its server.
    for line in sys.stdin.buffer:
        if line.strip():
            send(reply_line(agent, line))


def main():
    mode, model_dir = sys.argv[1:3]
    if mode == "download":
        from huggingface_hub import snapshot_download
        snapshot_download(repo_id=sys.argv[3], revision=sys.argv[4], local_dir=model_dir)
        return
    # Refuse a missing local path before load can interpret it as a Hub repo ID.
    if not Path(model_dir).is_dir():
        raise ValueError("Local model is missing")
    if mode == "serve":
        serve(model_dir)
        return
    if mode != "verify":
        raise ValueError("Unknown mode")
    import laya_mlx
    with contextlib.redirect_stdout(sys.stderr):
        laya_mlx.load(model_dir, dtype="float16")
    print(json.dumps({"ok": True}))


if __name__ == "__main__":
    main()

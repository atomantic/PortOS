"""Resident, offline MLX speech worker. Each request emits WAV packets and a completion marker."""
import base64
import contextlib
import io
import json
from pathlib import Path
import sys
import wave

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _runner_common import emit_result


def render(model, request, mini, np):
    stream = request['stream']
    options = dict(seed=request['seed'], stream=stream, streaming_interval=0.32, max_tokens=1810)
    if mini:
        options.update(voice=request['voice'])
    else:
        options.update(instruct=request['instructions'], ref_audio=request.get('reference'))
    frames = 0
    for result in model.generate(request['text'], **options):
        samples = np.asarray(result.audio, dtype=np.float32).reshape(-1)
        if not samples.size:
            continue
        frames += samples.size
        if result.sample_rate != 44100 or frames >= 44100 * 120 or not np.isfinite(samples).all():
            raise ValueError("Invalid or overlong voice output")
        data = io.BytesIO()
        with wave.open(data, 'wb') as wav:
            wav.setparams((1, 2, 44100, 0, 'NONE', 'NONE'))
            wav.writeframes((np.clip(samples, -1, 1) * 32767).astype('<i2').tobytes())
        yield base64.b64encode(data.getbuffer()).decode('ascii')
    if not frames:
        raise ValueError("Empty voice output")


def main():
    root = Path.cwd()
    sys.path.insert(0, str(root / 'backend'))
    with contextlib.redirect_stdout(sys.stderr):
        import numpy as np
        from mlx_audio.tts import load
        model = load(str(root / sys.argv[1]))
    if '--probe' in sys.argv:
        return
    for line in sys.stdin:
        try:
            request = json.loads(line)
            packets = render(model, request, sys.argv[1] == 'mini', np)
            while True:
                with contextlib.redirect_stdout(sys.stderr):
                    packet = next(packets, None)
                if packet is None:
                    break
                emit_result({'wav': packet})
            emit_result({'done': True})
        except Exception as exc:
            emit_result({'error': type(exc).__name__})


if __name__ == '__main__':
    main()

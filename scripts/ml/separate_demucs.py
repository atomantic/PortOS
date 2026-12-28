"""Run Demucs on PortOS's pinned, data-only checkpoints.

The `demucs` CLI downloads an unpinned Hugging Face branch, imports whatever
class the checkpoint metadata names, and falls back to unpickling a `.th`
archive. This runner does none of that: it accepts only the models below at the
commit passed by the server, constructs `HTDemucs` itself and has no fallback.

Usage: separate_demucs.py [--two-stems=STEM] -n MODEL --revision SHA -d DEVICE -o OUT AUDIO
"""
import argparse
import json
import re
from pathlib import Path

# name -> (repository, the bag's exact member signatures). Revisions live in the
# JS model table (server/lib/music/demucsStemModes.js) and arrive by --revision.
MODELS = {
    'htdemucs_ft': ('adefossez/HTDemucs-ft', ('f7e0c4bc', 'd12395a8', '92cfc3b6', '04573f0d')),
    'htdemucs_6s': ('adefossez/HTDemucs-6s', ('5c90dfd2',)),
}
KLASS = 'demucs.htdemucs.HTDemucs'


def parse_args():
    parser = argparse.ArgumentParser(description='Separate stems with a pinned Demucs model')
    parser.add_argument('--two-stems', dest='stem')
    parser.add_argument('-n', dest='model', required=True, choices=sorted(MODELS))
    parser.add_argument('--revision', required=True)
    parser.add_argument('-d', dest='device', required=True)
    parser.add_argument('-o', dest='out', required=True, type=Path)
    parser.add_argument('audio', type=Path)
    args = parser.parse_args()
    if not re.fullmatch(r'[0-9a-f]{40}', args.revision):
        parser.error('--revision must be a full 40-character commit SHA')
    if not args.audio.is_file():
        parser.error(f'audio file not found: {args.audio}')
    return args


def read_checkpoint(path):
    """Return `(kwargs, tensors)` after checking the metadata names only HTDemucs."""
    from safetensors import safe_open
    from demucs.hf import _decode_json
    with safe_open(path, framework='pt') as file:
        metadata = file.metadata() or {}
        if 'structure' in metadata:
            raise ValueError('refusing checkpoint: unexpected structure metadata')
        if metadata.get('klass') != KLASS:
            raise ValueError(f'refusing checkpoint: unexpected model class {metadata.get("klass")!r}')
        if json.loads(metadata['args']) != []:
            raise ValueError('refusing checkpoint: unexpected positional model arguments')
        kwargs = _decode_json(json.loads(metadata['kwargs']))
        return kwargs, {key: file.get_tensor(key) for key in file.keys()}


def load_bag(name, revision):
    import yaml
    from huggingface_hub import hf_hub_download
    from demucs.apply import BagOfModels
    from demucs.htdemucs import HTDemucs
    from demucs.states import load_model

    repo, signatures = MODELS[name]

    def fetch(filename):
        return hf_hub_download(repo, filename, revision=revision, token=False)

    with open(fetch(f'{name}.yaml'), encoding='utf-8') as file:
        bag = yaml.safe_load(file)
    if not isinstance(bag, dict) or bag.get('models') != list(signatures):
        raise ValueError(f'refusing {name}: the bag does not list the expected models')
    # Every checkpoint is checked before the first one is instantiated.
    checkpoints = [read_checkpoint(fetch(f'{signature}.safetensors')) for signature in signatures]
    models = [load_model({'klass': HTDemucs, 'args': [], 'kwargs': kwargs, 'state': tensors})
              for kwargs, tensors in checkpoints]
    verified = BagOfModels(models, bag.get('weights'), bag.get('segment'))
    verified.eval()
    return verified


def separate(args):
    bag = load_bag(args.model, args.revision)
    if args.stem is not None and args.stem not in bag.sources:
        raise ValueError(f'stem {args.stem!r} is not in {args.model}')

    from demucs.api import Separator
    from demucs.audio import save_audio

    class PinnedSeparator(Separator):
        def _load_model(self):
            self._model = bag
            self._audio_channels = bag.audio_channels
            self._samplerate = bag.samplerate

    separator = PinnedSeparator(model=args.model, device=args.device, progress=True)
    _, stems = separator.separate_audio_file(args.audio)
    if args.stem is not None:
        selected = stems.pop(args.stem)
        stems = {args.stem: selected, f'no_{args.stem}': sum(stems.values())}

    folder = args.out / args.model / args.audio.stem
    folder.mkdir(parents=True, exist_ok=True)
    for stem, source in stems.items():
        save_audio(source, folder / f'{stem}.wav', samplerate=separator.samplerate)


if __name__ == '__main__':
    separate(parse_args())

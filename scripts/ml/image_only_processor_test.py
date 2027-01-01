"""The Pillow-backed Qwen processors against recorded torchvision output.

Needs torch and transformers, which hosted CI does not have. The tokenizer and
processor config are built here, so nothing is downloaded. Re-record, in an
interpreter that has torchvision: `python image_only_processor_test.py --record`.
"""
import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path

RECORD = '--record' in sys.argv

if not RECORD:
    # Hide torchvision, so an interpreter that still has it tests the Pillow path too.
    _find_spec = importlib.util.find_spec
    importlib.util.find_spec = lambda name, *args: None if name == 'torchvision' else _find_spec(name, *args)

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import z_image_turbo as runner  # noqa: E402

import transformers  # noqa: E402

FIXTURES = Path(__file__).resolve().parent / 'fixtures' / 'image_only_processor'
# Rows of un-normalised patches, every case stacked.
PIXELS = {'QwenImage21Pipeline': 'QwenImage21Pipeline.png', 'QwenImageEditPipeline': 'QwenImageEditPipeline.png'}
PROFILES = {
    'QwenImage21Pipeline': dict(patch_size=16, image_mean=[0.5] * 3, image_std=[0.5] * 3),
    'QwenImageEditPipeline': dict(
        patch_size=14,
        image_mean=[0.48145466, 0.4578275, 0.40821073],
        image_std=[0.26862954, 0.26130258, 0.27577711],
    ),
}


def picture(width, height, mode='RGB'):
    # Photo-like gradients. Hard one-pixel edges resized up on one axis and down
    # on the other can differ from torchvision by more than 2/255.
    y, x = np.mgrid[0:height, 0:width]
    planes = [127 + 120 * np.sin(x / 23) * np.cos(y / 31), x * 255 / width, y * 255 / height, 64 + 191 * x / width]
    return Image.fromarray(np.stack(planes[:len(mode)], -1).astype(np.uint8), mode)


def cases():
    return {
        'landscape': [picture(236, 164)],
        'rgba': [picture(128, 96, 'RGBA')],
        'portrait': [picture(90, 165)],
        'tiny': [picture(7, 5)],
        'multiple': [picture(180, 120), picture(48, 64, 'RGBA'), picture(100, 160)],
    }


def write_processor(repo, profile):
    from tokenizers import Tokenizer, models, pre_tokenizers

    words = ['<unk>', '<|pad|>', '<|image_pad|>', '<|video_pad|>', '<|vision_start|>', '<|vision_end|>', 'make', 'it', 'blue']
    backend = Tokenizer(models.WordLevel({word: index for index, word in enumerate(words)}, unk_token='<unk>'))
    backend.pre_tokenizer = pre_tokenizers.WhitespaceSplit()
    tokenizer = transformers.PreTrainedTokenizerFast(
        tokenizer_object=backend, unk_token='<unk>', pad_token='<|pad|>',
        additional_special_tokens=words[2:6],
    )
    folder = Path(repo) / 'processor'
    tokenizer.save_pretrained(folder)
    (folder / 'preprocessor_config.json').write_text(json.dumps(dict(
        profile, image_processor_type='Qwen2VLImageProcessorFast', merge_size=2, temporal_patch_size=2,
        resample=3, size={'shortest_edge': 4096, 'longest_edge': 16384},
    )))
    # Shipped by both repos; only the stock processor (the recording) reads it.
    (folder / 'video_preprocessor_config.json').write_text(json.dumps({'video_processor_type': 'Qwen2VLVideoProcessor'}))


def process(processor, images):
    text = ' '.join(['<|vision_start|> <|image_pad|> <|vision_end|>'] * len(images)) + ' make it blue'
    return processor(text=[text], images=images, padding=True, return_tensors='pt')


def pixel_steps(output, profile):
    """Undo normalisation: rows of patches in 0..255 steps."""
    values = output['pixel_values'].numpy()
    per_channel = values.shape[1] // 3
    mean, std = (np.repeat(profile[key], per_channel) for key in ('image_mean', 'image_std'))
    return (values * std + mean) * 255


def record():
    FIXTURES.mkdir(parents=True, exist_ok=True)
    recorded = {}
    for pipeline_class, profile in PROFILES.items():
        with tempfile.TemporaryDirectory() as repo:
            write_processor(repo, profile)
            base = getattr(transformers, runner.IMAGE_PROCESSOR_CLASSES[pipeline_class])
            processor = base.from_pretrained(Path(repo) / 'processor')
            assert not type(processor.image_processor).__name__.endswith('Pil'), 'recording needs torchvision'
            rows, entries = [], {}
            for name, images in cases().items():
                output = process(processor, images)
                rows.append(np.rint(pixel_steps(output, profile)).astype(np.uint8))
                entries[name] = {'input_ids': output['input_ids'].tolist(), 'grid': output['image_grid_thw'].tolist()}
            Image.fromarray(np.concatenate(rows)).save(FIXTURES / PIXELS[pipeline_class], optimize=True)
            recorded[pipeline_class] = entries
    (FIXTURES / 'torchvision.json').write_text(json.dumps(recorded, separators=(',', ':')) + '\n')


LOCKED_PIN = next(
    line for line in (Path(__file__).parent / 'requirements' / 'requirements-flux2-mlx.txt').read_text().splitlines()
    if line.startswith('transformers==')
)


# Older releases' Pillow processors size images differently, and only ever run beside torchvision.
@unittest.skipUnless(LOCKED_PIN == f'transformers=={transformers.__version__}', f'needs the locked {LOCKED_PIN}')
class ImageOnlyProcessor(unittest.TestCase):
    def load(self, pipeline_class, repo):
        write_processor(repo, PROFILES[pipeline_class])
        processor = runner.load_image_only_processor(pipeline_class, repo)
        self.assertTrue(type(processor.image_processor).__name__.endswith('Pil'))
        self.assertFalse(hasattr(processor, 'video_processor'))
        return processor

    def test_matches_the_recorded_torchvision_result(self):
        recorded = json.loads((FIXTURES / 'torchvision.json').read_text())
        for pipeline_class, profile in PROFILES.items():
            with tempfile.TemporaryDirectory() as repo, Image.open(FIXTURES / PIXELS[pipeline_class]) as stored:
                processor = self.load(pipeline_class, repo)
                expected_rows, start = np.asarray(stored).astype(np.float64), 0
                for name, images in cases().items():
                    with self.subTest(pipeline_class=pipeline_class, case=name):
                        output = process(processor, images)
                        expected = recorded[pipeline_class][name]
                        self.assertEqual(output['input_ids'].tolist(), expected['input_ids'])
                        self.assertEqual(output['image_grid_thw'].tolist(), expected['grid'])
                        actual = pixel_steps(output, profile)
                        difference = np.abs(actual - expected_rows[start:start + len(actual)])
                        self.assertLessEqual(difference.max(), 2.01)
                        start += len(actual)
                self.assertEqual(start, len(expected_rows))

    def test_video_input_is_rejected(self):
        for pipeline_class in PROFILES:
            with self.subTest(pipeline_class=pipeline_class), tempfile.TemporaryDirectory() as repo:
                processor = self.load(pipeline_class, repo)
                with self.assertRaisesRegex(ValueError, 'Video input is not supported'):
                    processor(text=['<|video_pad|>'], videos=[np.zeros((2, 28, 28, 3), dtype=np.uint8)])


if __name__ == '__main__':
    if RECORD:
        record()
    else:
        unittest.main()

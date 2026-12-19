#!/usr/bin/env node
/** Offline prototype; never reads or changes catalog or music-video records. */
import { readFile, mkdir, writeFile, copyFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { greyboxSequenceSchema, greyboxSequenceFrames, evaluateGreyboxSequence } from '../server/lib/greybox/greyboxSequence.js';

async function main() {
  const { values } = parseArgs({ options: { input: { type: 'string' }, output: { type: 'string' }, shot: { type: 'string' }, 'plan-only': { type: 'boolean' } } });
  if (!values.input || !values.output) throw new Error('Usage: node scripts/greybox-sequence.js --input plan.json --output NEW_DIRECTORY [--shot clip-id] [--plan-only]');
  const source = await readFile(resolve(values.input), 'utf8');
  const plan = greyboxSequenceSchema.parse(JSON.parse(source));
  const frames = greyboxSequenceFrames(plan).filter((frame) => !values.shot || frame.clipId === values.shot);
  if (!frames.length) throw new Error('No frames selected; check --shot');
  for (const frame of frames) evaluateGreyboxSequence(plan, frame.clipId, frame.timeSec);
  const output = resolve(values.output);
  await mkdir(output, { recursive: false }); // Existing and partial exports are never overwritten.
  await writeFile(join(output, 'source.json'), source, { flag: 'wx' });
  const manifest = {
    version: 1, sourceSha256: createHash('sha256').update(source).digest('hex'), fps: plan.fps,
    coordinateSystem: 'meters, Y up, floor y=0', timing: 'absolute master seconds; half-open shot ranges',
    status: values['plan-only'] ? 'planned' : 'capturing',
    limitations: ['Position/facing proxies only, not skeletal skating or foot-contact reference.', 'Layout pass only; no depth, normals, masks, GLB animation or generative-model submission.'],
    frames,
    clips: [...new Set(frames.map((frame) => frame.clipId))].map((id, index) => ({ id, directory: `clip-${String(index + 1).padStart(4, '0')}-${id}` })),
  };
  const saveManifest = () => writeFile(join(output, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await saveManifest();
  if (values['plan-only']) { console.log(`📋 Planned ${frames.length} frames; no browser or encoder started`); return; }
  const { renderGreyboxFrames } = await import('../server/services/greyboxRender.js');
  const { findFfmpeg } = await import('../server/lib/ffmpeg.js');
  const { encodeGreyboxSequence, greyboxFramePath } = await import('../server/services/greyboxSequenceEncode.js');
  const bin = await findFfmpeg({ requiredEncoder: 'libx264' });
  if (!bin) throw new Error('An installed ffmpeg with libx264 is required; nothing will be downloaded');
  const paths = new Map();
  for (const clip of manifest.clips) {
    const directory = join(output, clip.directory);
    await mkdir(directory);
    paths.set(clip.id, directory);
  }
  function* samples() {
    for (const frame of frames) yield evaluateGreyboxSequence(plan, frame.clipId, frame.timeSec);
  }
  const controller = new AbortController();
  const cancel = () => controller.abort(new Error('Sequence export interrupted'));
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    await renderGreyboxFrames(samples(), async (png, index) => {
      const frame = frames[index];
      await writeFile(greyboxFramePath(paths.get(frame.clipId), frame.shotFrame), Buffer.from(png, 'base64'), { flag: 'wx' });
      if (index % plan.fps === 0) console.log(`🎞️ Captured ${index + 1}/${frames.length} frames`);
    }, { signal: controller.signal });
    for (const [shotId, directory] of paths) {
      controller.signal.throwIfAborted();
      const count = frames.filter((frame) => frame.clipId === shotId).length;
      await copyFile(greyboxFramePath(directory, 0), join(directory, 'start.png'));
      await copyFile(greyboxFramePath(directory, count - 1), join(directory, 'end.png'));
      await encodeGreyboxSequence(bin, directory, plan.fps, controller.signal);
    }
    manifest.status = 'complete';
    await saveManifest();
    console.log(`✅ Exported ${paths.size} reference clips and their start/end frames`);
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

main().catch((error) => { console.error(`❌ greybox sequence: ${error.message}`); process.exitCode = 1; });

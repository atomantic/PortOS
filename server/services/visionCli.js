/**
 * CLI vision invocation building (codex / claude-code / grok / agy with vision).
 *
 * CLI providers read a prompt from stdin (or `--print` for agy) and images from FILES. This module
 * stages the images and builds the per-provider argv; it never spawns. Every CLI vision run goes
 * through `runner.js` (via `runPromptThroughProvider` with `screenshots`), which applies the
 * hub's `toolFree` image-read posture (#15576).
 *
 * Attachment conventions (mirrors `imageGen/codex.js` for codex):
 *   - codex:  `codex exec -i <file> '<prompt>'`.
 *   - others (claude-code, grok, agy): the images are written into a fresh temp dir that becomes
 *     the spawn cwd, and the prompt references them by basename.
 */

import { rm, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { detectImageFormat } from '../lib/mimeTypes.js';
import { buildCliArgs } from '../lib/cliProviderArgs.js';
import { resolveCliModel, isCodexProvider, buildCodexStartupArgs, buildEffortArgs } from '../lib/provider/providerModels.js';

const IMAGE_BASENAME = 'vision-input.png';

// Codex matches on id OR command basename (shared isCodexProvider) so a renamed or
// path-configured codex provider still takes the `-i` path.

/**
 * Decode a `data:image/...;base64,...` URL to raw bytes. Throws on a malformed URL.
 * Pure; exported for tests.
 */
export function decodeImageDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    throw new Error('dataUrl must be a base64 image data URL');
  }
  const comma = dataUrl.indexOf(',');
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : '';
  if (!base64) throw new Error('dataUrl has no base64 payload');
  return Buffer.from(base64, 'base64');
}

/**
 * Build the spawn invocation (command, argv, stdin, cwd) for a vision CLI call.
 * `imageDir` is the temp dir holding the image file(s). Pure; exported so the
 * per-provider attachment convention is testable without spawning.
 *
 * `opts.imageNames` defaults to `[IMAGE_BASENAME]`; a multi-frame call passes
 * `vision-1.jpg`, `vision-2.jpg`, … and the prompt names them in chronological order.
 *
 * `opts.effort` is a per-call reasoning-effort override (same contract as
 * `runPromptThroughProvider`): codex gets `-c model_reasoning_effort=…`, other stdin
 * CLIs inherit it through `buildCliArgs`.
 *
 * @returns {{ command: string, args: string[], stdin: string|null, cwd: string }}
 */
export function buildCliVisionInvocation(provider, model, imageDir, prompt, opts = {}) {
  const imageNames = Array.isArray(opts.imageNames) && opts.imageNames.length
    ? opts.imageNames
    : [IMAGE_BASENAME];
  const effort = opts.effort || provider?.effort || null;
  if (isCodexProvider(provider)) {
    const baseArgs = Array.isArray(provider.args) ? provider.args : [];
    const hasExec = baseArgs.includes('exec');
    // Resolve the codex sentinel (`codex-configured-default`) to null so `-m` is omitted
    // and codex uses ~/.codex/config.toml; the sentinel verbatim names a non-existent
    // model. Same resolution as buildCliArgs.
    const codexModel = resolveCliModel(model);
    const imageFlags = imageNames.flatMap((name) => ['-i', join(imageDir, name)]);
    const args = [
      ...(hasExec ? baseArgs : [...baseArgs, 'exec']),
      '--skip-git-repo-check',
      // Disable codex's startup update check (see buildCodexStartupArgs): this path runs
      // under a hard vision timeout that a network stall or `brew upgrade` would blow.
      // No-op when the user pinned the key in provider.args.
      ...buildCodexStartupArgs(baseArgs),
      ...imageFlags,
      ...buildEffortArgs(effort, provider, baseArgs, model),
      ...(codexModel ? ['-m', String(codexModel)] : []),
      prompt,
    ];
    return { command: provider.command || 'codex', args, stdin: null, cwd: imageDir };
  }

  // Claude Code and other stdin CLIs: buildCliArgs gives `-p -` + `--model` + optional
  // `--effort`; the image(s) ride in the spawn cwd, opened by basename.
  const args = buildCliArgs({ ...provider, defaultModel: model, effort });
  const listed = imageNames.map((n) => `"${n}"`).join(', ');
  const stdin = imageNames.length === 1
    ? `${prompt}\n\nThe image to analyze is the file ${listed} in the current directory.`
    : `${prompt}\n\nThe images to analyze are the files ${listed} in the current directory, in chronological order.`;
  return { command: provider.command, args, stdin, cwd: imageDir };
}

/**
 * Stage already-validated image files for the ordinary CLI runner. The caller owns the
 * returned cleanup function and must keep the directory alive until the child has
 * reached a terminal state.
 */
export async function prepareCliVisionRun({ provider, imagePaths, prompt, model, effort }) {
  const paths = (Array.isArray(imagePaths) ? imagePaths : []).filter((value) => typeof value === 'string' && value);
  if (!paths.length) throw new Error('At least one image path is required');
  for (const imagePath of paths) {
    if (!existsSync(imagePath)) throw new Error(`Vision image not found: ${imagePath}`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'portos-vision-run-'));
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const stage = async () => {
    const { stripImageMetadataOrRefuse } = await import('../lib/image/imageClean.js');
    const imageNames = [];
    for (let index = 0; index < paths.length; index += 1) {
      const bytes = await stripImageMetadataOrRefuse(await readFile(paths[index]));
      const name = `vision-${index + 1}${detectImageFormat(bytes)?.ext ?? (extname(paths[index]) || '.jpg')}`;
      await writeFile(join(dir, name), bytes, { mode: 0o600 });
      imageNames.push(name);
    }
    return { invocation: buildCliVisionInvocation(provider, model, dir, prompt, { imageNames, effort }), cleanup };
  };
  // The caller only gets `cleanup` on success.
  return stage().catch(async (error) => {
    await cleanup().catch(() => {});
    throw error;
  });
}

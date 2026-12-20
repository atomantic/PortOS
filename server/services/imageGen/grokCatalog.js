/**
 * Image Gen — which image tools the installed Grok Build CLI offers.
 *
 * Grok's tool catalog changed between CLI generations and PortOS prompts must name the
 * tools the install really has (#21493):
 *  - legacy (1.x): `image_gen` (text only) plus `image_edit`, whose `image` array carries
 *    every init/reference image; aspect ratios 1:1 16:9 9:16 4:3 3:4 3:2 2:3.
 *  - unified (2.x, `grok --version` ends in `[unified]`): one `GenerateImage` tool whose
 *    `reference_image_paths` carries init/reference images; aspect ratios 1:1 4:3 3:4
 *    16:9 9:16 only. `image_edit` does not exist, so a prompt naming it is refused.
 *
 * The CLI is probed once per process (per binary) with a free `--version` call. A CLI whose
 * version cannot be identified fails fast: any prompt would be a guess at a tool name, and a
 * wrong guess burns a whole agent turn that is certain to fail.
 */

import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/errorHandler.js';
import { GROK_ASPECT_RATIOS, GROK_UNIFIED_ASPECT_RATIOS } from '../../lib/image/imageGenCapabilities.js';

const DEFAULT_BIN = 'grok';
const VERSION_RE = /(\d+)\.(\d+)\.(\d+)/;
const UNIFIED_TAG_RE = /\[unified\]/i;
// First major version that ships the unified tool catalog.
const UNIFIED_MAJOR = 2;

export const GROK_CATALOGS = Object.freeze({
  legacy: Object.freeze({
    kind: 'legacy', generateTool: 'image_gen', editTool: 'image_edit', referenceParam: 'image',
    aspectRatios: GROK_ASPECT_RATIOS,
  }),
  unified: Object.freeze({
    kind: 'unified', generateTool: 'GenerateImage', editTool: 'GenerateImage', referenceParam: 'reference_image_paths',
    aspectRatios: GROK_UNIFIED_ASPECT_RATIOS,
  }),
});

/** The image tool a render calls: the edit tool whenever it carries any input image. */
export const grokImageToolFor = (catalog, hasInputImage) => (hasInputImage ? catalog.editTool : catalog.generateTool);

/** Classify `grok --version` output; null when the generation cannot be identified. */
export function grokCatalogFromVersionOutput(output = '') {
  const text = String(output);
  if (UNIFIED_TAG_RE.test(text)) return GROK_CATALOGS.unified;
  const match = text.match(VERSION_RE);
  if (!match) return null;
  return Number(match[1]) >= UNIFIED_MAJOR ? GROK_CATALOGS.unified : GROK_CATALOGS.legacy;
}

const unidentifiable = (why) => new ServerError(
  `Could not identify the Grok CLI version (${why}), so PortOS cannot tell whether it offers the GenerateImage or the image_edit tool. Update or reinstall the Grok CLI, or switch this render to Codex.`,
  { status: 503, code: 'GROK_CLI_UNIDENTIFIED' },
);

async function probe(bin) {
  const { command, args } = prepareCliSpawn(bin, ['--version']);
  const result = await bufferedSpawn(command, args, { timeoutMs: 15_000, shell: false });
  if (result.error) throw unidentifiable(`CLI not found: ${result.error?.message || String(result.error)}`);
  if (result.timedOut) throw unidentifiable('--version timed out');
  if (result.code !== 0) throw unidentifiable(`--version exited ${result.code}`);
  const catalog = grokCatalogFromVersionOutput(`${result.stdout}${result.stderr}`);
  if (!catalog) throw unidentifiable('no version in --version output');
  return { catalog, version: `${result.stdout}${result.stderr}`.match(VERSION_RE)?.[0] ?? null };
}

const probes = new Map();

/**
 * The tool catalog of the Grok CLI at `bin`, probed once per process. A failed probe is not
 * cached, so installing or upgrading the CLI takes effect without a PortOS restart.
 */
export const detectGrokCatalog = ({ bin } = {}) => detectGrokProbe({ bin }).then(({ catalog }) => catalog);

/** The CLI's `x.y.z` version from the same once-per-process probe; null when unreadable. */
export const detectGrokVersion = ({ bin } = {}) => detectGrokProbe({ bin }).then(({ version }) => version);

function detectGrokProbe({ bin } = {}) {
  const key = bin || DEFAULT_BIN;
  if (!probes.has(key)) {
    const pending = probe(key);
    probes.set(key, pending);
    pending.catch(() => { if (probes.get(key) === pending) probes.delete(key); });
  }
  return probes.get(key);
}

export const _resetGrokCatalogCacheForTests = () => probes.clear();

/**
 * Launch arguments that move every whisper-server route under an unguessable prefix.
 *
 * whisper-server has no API key and answers every browser origin, so the prefix is what keeps a web page
 * out: without it, `/inference` and `/load` do not exist. PortOS puts the prefix in its own calls.
 */

import { execFile } from '../childProcess.js';

const HELP_TIMEOUT_MS = 5000;

// An unknown flag makes whisper-server exit, so an older build keeps its plain launch line.
const listsRequestPath = (bin) => new Promise((resolve) => {
  execFile(bin, ['--help'], { timeout: HELP_TIMEOUT_MS }, (_error, stdout, stderr) => {
    resolve(`${stdout || ''}${stderr || ''}`.includes('--request-path'));
  });
});

/** `['--request-path', '/<key>']`, or `[]` with one log line when this build has no such flag. */
export async function whisperRequestPathArgs(bin, key) {
  if (await listsRequestPath(bin)) return ['--request-path', `/${key}`];
  console.log('⚠️ This whisper-server has no --request-path, so web pages on this machine can reach it. Update whisper.cpp to close it.');
  return [];
}

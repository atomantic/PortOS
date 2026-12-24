/** Name a local file without its folders in data that leaves this computer: `<data>/loras/x.safetensors` becomes `x.safetensors`. */
import { homedir, tmpdir } from 'node:os';
import { PATHS } from '../fileUtils.js';
import { mapStringsDeep } from '../secretText.js';
import { escapeRegExp } from '../textUtils.js';

const SEPARATOR = '[\\\\/]+';
const folderPattern = (folder) => folder.split(/[\\/]+/).map(escapeRegExp).join(SEPARATOR);

let patterns;
/** Built on first use: only this computer's own folders. A story may mention `/home/ada`, and `/data/images/x.png` is a URL. */
function localPaths() {
  if (patterns) return patterns;
  // The longest folder goes first, so a path in PortOS is not cut at the home folder.
  const folders = [PATHS.data, PATHS.installRoot, PATHS.root, homedir(), tmpdir()]
    .filter((folder) => folder?.length > 1).sort((a, b) => b.length - a.length);
  const folder = `(?:${SEPARATOR}private)?(?:${folders.map(folderPattern).join('|')})`;
  patterns = {
    // Folder names can hold spaces. Only a value that is one path from start to end shows where such a path stops.
    whole: new RegExp(`^${folder}${SEPARATOR}[^\\n"'\`<>]*\\.\\w+$`, 'i'),
    inText: new RegExp(`(?<![\\w.-])${folder}(?:${SEPARATOR}([^\\s"'\`<>]*))?(?![\\w-]|\\.\\w)`, 'gi'),
  };
  return patterns;
}

const lastName = (path) => path.split(/[\\/]/).pop();

/** The same JSON value, with every path into one of this computer's folders cut to its last name; the folder alone, which can be a user name, goes. */
export const withoutLocalPaths = (value) => mapStringsDeep(value, (text) => (
  localPaths().whole.test(text) ? lastName(text) : text.replace(localPaths().inText, (_path, rest = '') => lastName(rest))
));

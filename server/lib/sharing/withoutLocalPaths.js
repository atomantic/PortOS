/** Name a local file without its folders in data that leaves this computer: `<data>/loras/x.safetensors` becomes `x.safetensors`. */
import { homedir, tmpdir } from 'node:os';
import { PATHS } from '../fileUtils.js';
import { mapStringsDeep } from '../secretText.js';
import { escapeRegExp } from '../textUtils.js';

const SEPARATOR = '[\\\\/]+';
const folderPattern = (folder) => folder.split(/[\\/]+/).map(escapeRegExp).join(SEPARATOR);

// Only this computer's own folders: a story may mention `/home/ada`, and a record may hold `/data/images/x.png` as a URL.
// The longest folder goes first, so a path in PortOS is not cut at the home folder.
const FOLDERS = [PATHS.data, PATHS.installRoot, PATHS.root, homedir(), tmpdir()]
  .filter((folder) => folder?.length > 1).sort((a, b) => b.length - a.length);
const FOLDER = `(?:${SEPARATOR}private)?(?:${FOLDERS.map(folderPattern).join('|')})`;
// Folder names can hold spaces. Only a value that is one path from start to end shows where such a path stops.
const ONLY_A_PATH = new RegExp(`^${FOLDER}${SEPARATOR}[^\\n"'\`<>]*\\.\\w+$`, 'i');
const LOCAL_PATH = new RegExp(`(?<![\\w.-])${FOLDER}(?:${SEPARATOR}([^\\s"'\`<>]*))?(?![\\w-]|\\.\\w)`, 'gi');

const lastName = (path) => path.split(/[\\/]/).pop();

/** The same JSON value, with every path into one of this computer's folders cut to its last name; the folder alone, which can be a user name, goes. */
export const withoutLocalPaths = (value) => mapStringsDeep(value, (text) => (
  ONLY_A_PATH.test(text) ? lastName(text) : text.replace(LOCAL_PATH, (_path, rest = '') => lastName(rest))
));

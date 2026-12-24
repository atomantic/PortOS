import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PATHS } from '../fileUtils.js';
import { withoutLocalPaths } from './withoutLocalPaths.js';

const home = homedir();

it.each([
  [join(PATHS.data, 'loras', 'style.safetensors'), 'style.safetensors'],
  [join(tmpdir(), 'upload-1.png'), 'upload-1.png'],
  [`Copied ${join(home, 'Pictures', 'kite.png')}, "${join(home, 'a', 'b.png')}" and file://${join(home, 'c.png')}.`, 'Copied kite.png, "b.png" and file:c.png.'],
  [join(home, 'x', 'y').replaceAll(/[\\/]/g, '\\\\'), 'y'],
  [join(home, 'My Files', 'a b', 'kite 1.png'), 'kite 1.png'],
  [`cd ${home} first`, 'cd  first'],
])('names the file only: %s', (text, expected) => expect(withoutLocalPaths({ list: [text] })).toEqual({ list: [expected] }));

it.each([`${home}ville/x.png`, '/data/images/kite.png', 'https://example.com/a/b.png', 'and/or, 3/4, /home/someone-else/x', `example.com${home}/x`])(
  'keeps other text: %s', (text) => expect(withoutLocalPaths(text)).toBe(text),
);

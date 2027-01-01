// Observe the native file and directory reads made in a recording Vitest worker.
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const asPath = value => value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : value;

// A glob observes membership below its literal prefix, relative to its own cwd.
function globRoot(pattern, cwd) {
  const parts = pattern.split(/[\\/]/);
  const wildcard = parts.findIndex(part => /[*?[{(!+@]/.test(part));
  return wildcard === -1 ? dirname(resolve(cwd, pattern)) : resolve(cwd, parts.slice(0, wildcard).join(sep) || (isAbsolute(pattern) ? sep : '.'));
}

export function observeMemoReads(dir, repoRoot, worker) {
  // The suite may mock the imported fs module. Patch the actual Node builtins,
  // including their ESM named exports, and retain the real writer for teardown.
  const fs = process.getBuiltinModule('fs');
  const write = fs.writeFileSync;
  const files = new Set();
  const directories = new Set();
  const restore = [];
  const note = (value, into) => {
    const path = asPath(value);
    if (typeof path !== 'string') return; // fd/FileHandle has no pathname.
    const rel = relative(repoRoot, resolve(path));
    if (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) into.add(rel.split(sep).join('/') || '.');
  };
  function wrap(target, name, into) {
    const original = target[name];
    if (!original) return;
    target[name] = function (...args) {
      try {
        if (name === 'glob' || name === 'globSync') {
          const cwd = asPath(args[1]?.cwd) ?? process.cwd();
          for (const pattern of [args[0]].flat()) note(globRoot(pattern, cwd), directories);
        } else note(args[0], into);
      } catch { /* Let the original enforce its path/argument contract. */ }
      return Reflect.apply(original, this, args);
    };
    restore.push(() => { target[name] = original; });
  }
  const asyncMethods = { readFile: files, readdir: directories, opendir: directories, glob: directories };
  const fsMethods = { ...asyncMethods, readFileSync: files, createReadStream: files,
    readdirSync: directories, opendirSync: directories, globSync: directories };
  for (const [name, into] of Object.entries(fsMethods)) wrap(fs, name, into);
  for (const [name, into] of Object.entries(asyncMethods)) wrap(fs.promises, name, into);
  syncBuiltinESMExports();
  return () => {
    for (const reset of restore) reset();
    syncBuiltinESMExports();
    for (const id of worker.dependencies) {
      if (isAbsolute(id)) files.delete(relative(repoRoot, id).split(sep).join('/'));
    }
    const test = relative(repoRoot, worker.filepath).split(sep).join('/');
    const name = createHash('sha256').update(test).digest('hex');
    write(join(dir, `${name}.reads`), JSON.stringify({ test, files: [...files], directories: [...directories] }));
  };
}

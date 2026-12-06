/** Verify only the bounded original models named by the reviewed importer's empty-library report. */
import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { writeFileGuarded } from '../../lib/fileCore.js';
import { copyInput, optionalStat, stableInput } from './eidoverseRehearsalInput.js';
import { configuredEidoverseDirectories } from './eidoverseWorldUpgradePreflight.js';

const MAX_MODELS = 64;
const MAX_MODEL_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 96 * 1024 * 1024;
const unavailable = reason => ({ status: 'unavailable', reason });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function admittedName(name) {
  if (typeof name !== 'string' || name.length > 512 || name.includes('..')) return false;
  // Restrict library reads to the deployed model subtree. Dotfiles, empty
  // components, backslashes, percent escapes and absolute paths stay out.
  return /^store\/[0-9a-f]{16,64}\.(glb|vrm)$/.test(name)
    || /^eidoverse\/assets\/models\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(glb|vrm)$/i.test(name);
}

async function modelBase(app, store) {
  const variable = store ? 'OPT_DIR' : 'EIDOVERSE_DIR';
  const fallback = store ? 'assets/opt' : '../eidoverse-video';
  const roots = await configuredEidoverseDirectories(app, process.env[variable], variable, fallback);
  if (roots.length !== 1) throw new Error('Ambiguous model root');
  const [root] = roots;
  if (store && root === resolve(app.repoPath, fallback)) {
    return { root: await realpath(app.repoPath), prefix: ['assets', 'opt'] };
  }
  if (!store && app.companionRepoPaths?.some(path => resolve(path) === root) && (await optionalStat(root))?.isDirectory()) {
    return { root: await realpath(root), prefix: [] };
  }
  throw new Error('Unverified model root');
}

async function locate(base, name) {
  let path = base.root;
  for (const part of [...base.prefix, ...name.split('/')]) {
    path = join(path, part);
    if ((await optionalStat(path))?.isSymbolicLink()) throw new Error('Linked model path');
  }
  return path;
}

// The target may inspect lamps/geometry in addition to hashing original
// bytes. Admit self-contained binary glTF only; never let a model ask a
// decoder to open external texture or buffer URIs.
function selfContainedGlb(bytes) {
  if (bytes.length < 20 || bytes.readUInt32LE(0) !== 0x46546c67 || bytes.readUInt32LE(4) !== 2
    || bytes.readUInt32LE(8) !== bytes.length || bytes.readUInt32LE(16) !== 0x4e4f534a) return false;
  const length = bytes.readUInt32LE(12);
  if (!length || length > 2 * 1024 * 1024 || length % 4 || length > bytes.length - 20) return false;
  const bin = 20 + length;
  if (bin < bytes.length && (bin + 8 > bytes.length || bytes.readUInt32LE(bin + 4) !== 0x004e4942
    || bytes.readUInt32LE(bin) !== bytes.length - bin - 8)) return false;
  let uri = false;
  const doc = JSON.parse(bytes.toString('utf8', 20, 20 + length), (key, value) => {
    if (key === 'uri') uri = true;
    return value;
  });
  return doc?.asset?.version === '2.0' && !uri;
}

async function rootsFor(app, names) {
  const bases = new Map();
  for (const store of new Set(names.map(name => name.startsWith('store/')))) bases.set(store, await modelBase(app, store));
  return bases;
}

export async function verifyRehearsalModels(app, env, initial, rerun) {
  const inventory = initial.models;
  if (inventory?.hashed !== 0 || !Array.isArray(inventory.unhashed)) return unavailable('asset-report');
  const names = inventory.unhashed;
  if (names.length > MAX_MODELS || !names.every(admittedName)
    || new Set(names.map(name => name.toLowerCase())).size !== names.length) return unavailable('asset-input');

  const bases = await rootsFor(app, names).catch(() => null);
  if (!bases) return unavailable('asset-roots');
  let remainingBytes = MAX_TOTAL_BYTES;
  const originals = [];
  const missing = [];
  try {
    for (const name of names) {
      const store = name.startsWith('store/');
      const base = bases.get(store);
      const path = await locate(base, name);
      const { bytes, before } = await copyInput(path, Math.min(remainingBytes, MAX_MODEL_BYTES), true);
      const item = { store, name, path, before };
      originals.push(item);
      if (!before) { missing.push(name); continue; }
      if (await realpath(path) !== path || !selfContainedGlb(bytes)) return unavailable('asset-input');
      item.hash = digest(bytes);
      if (store && !item.hash.startsWith(name.slice(6, name.lastIndexOf('.')))) return unavailable('asset-input');
      remainingBytes -= bytes.length;
      item.destination = join(store ? env.OPT_DIR : env.EIDOVERSE_DIR, name);
      await mkdir(dirname(item.destination), { recursive: true, mode: 0o700 });
      if (await realpath(dirname(item.destination)) !== dirname(item.destination)) return unavailable('asset-input');
      await writeFileGuarded(item.destination, bytes, { flag: 'wx', mode: 0o600 });
    }
  } catch {
    return unavailable('asset-input');
  }
  const verified = names.length - missing.length;
  const expectedMissing = missing.toSorted();
  const final = verified ? await rerun() : initial;
  if (final.status === 'unavailable') return final;
  if (final.models?.hashed !== verified || !Array.isArray(final.models.unhashed)
    || final.models.unhashed.length !== missing.length
    || ![...final.models.unhashed].sort().every((name, i) => name === expectedMissing[i])) return unavailable('asset-report');
  try {
    const after = await rootsFor(app, names);
    for (const { store, name, before, path, destination, hash } of originals) {
      if (await locate(after.get(store), name) !== path) return unavailable('asset-changed');
      const current = await optionalStat(path);
      if (before ? !current || !stableInput(before, current) : current !== null) return unavailable('asset-changed');
      if (before) {
        if (await realpath(path) !== path) return unavailable('asset-changed');
        for (const file of [path, destination]) {
          if (digest((await copyInput(file, Number(before.size), false)).bytes) !== hash) return unavailable('asset-changed');
        }
      }
    }
  } catch {
    return unavailable('asset-changed');
  }
  return { ...final, originalModels: { requested: names.length, verified } };
}

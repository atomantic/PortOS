import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CONFIG_DIR = import.meta.dirname;
const ICONS_DIR = resolve(CONFIG_DIR, 'src/components/icons');
const ICONS_INDEX_PATH = resolve(ICONS_DIR, 'index.js');
const ICON_NODES_PATH = resolve(ICONS_DIR, 'iconNodes.js');
const CREATE_ICON_PATH = resolve(ICONS_DIR, 'createIcon.js');

export const VIRTUAL_ICON_PREFIX = '\0portos-icon:';

/**
 * Parse `client/src/components/icons/index.js` into `{ exportName -> nodeKey }`.
 * Throws on unrecognized non-comment statements so new icon exports never vanish silently.
 */
export function parseIconBarrel(source) {
  const locals = new Map();
  const exports = new Map();

  for (const rawLine of source.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*') || line.startsWith('import ')) {
      continue;
    }
    const created = line.match(/^(export )?const (\w+) = createIcon\(nodes\.(\w+)\);$/);
    if (created) {
      const [, isExport, name, nodeKey] = created;
      locals.set(name, nodeKey);
      if (isExport) exports.set(name, nodeKey);
      continue;
    }
    const alias = line.match(/^export const (\w+) = (\w+);$/);
    if (alias) {
      const [, name, target] = alias;
      const nodeKey = locals.get(target);
      if (!nodeKey) throw new Error(`splitIcons: alias ${name} references unknown local ${target}`);
      locals.set(name, nodeKey);
      exports.set(name, nodeKey);
      continue;
    }
    const namedExport = line.match(/^export \{([^}]+)\};$/);
    if (namedExport) {
      for (const part of namedExport[1].split(',')) {
        const pair = part.trim().match(/^(\w+)(?:\s+as\s+(\w+))?$/);
        if (!pair) throw new Error(`splitIcons: unsupported export clause "${part.trim()}"`);
        const [, localName, exportedName = localName] = pair;
        const nodeKey = locals.get(localName);
        if (!nodeKey) throw new Error(`splitIcons: export ${exportedName} references unknown local ${localName}`);
        exports.set(exportedName, nodeKey);
      }
      continue;
    }
    throw new Error(`splitIcons: unsupported statement in icons/index.js: ${line}`);
  }

  return exports;
}

/**
 * Build-only plugin that splits the monolithic `components/icons/index.js` +
 * `iconNodes.js` pair into one side-effect-free virtual module per icon node.
 * Cold boot (`app-initial`) then bundles only the icons the shell actually
 * imports, while page-only icons stay inside their lazy route chunks.
 */
export function splitIcons() {
  let iconNodes = null;
  let barrelCode = null;

  const ensureLoaded = async () => {
    if (iconNodes && barrelCode) return;
    const [nodesMod, indexSource] = await Promise.all([
      import(pathToFileURL(ICON_NODES_PATH).href),
      Promise.resolve(readFileSync(ICONS_INDEX_PATH, 'utf8')),
    ]);
    iconNodes = nodesMod;
    const exportMap = parseIconBarrel(indexSource);
    const lines = [];
    for (const [exportName, nodeKey] of exportMap) {
      if (!(nodeKey in iconNodes)) {
        throw new Error(`splitIcons: iconNodes.js is missing node "${nodeKey}" for export "${exportName}"`);
      }
      lines.push(`export { icon as ${exportName} } from ${JSON.stringify(`${VIRTUAL_ICON_PREFIX}${nodeKey}`)};`);
    }
    barrelCode = `${lines.join('\n')}\n`;
  };

  return {
    name: 'portos-split-icons',
    apply: (config, { command }) => command === 'build' && resolve(config.root ?? process.cwd()) === CONFIG_DIR,
    async buildStart() {
      iconNodes = null;
      barrelCode = null;
      await ensureLoaded();
    },
    resolveId(source) {
      if (source.startsWith(VIRTUAL_ICON_PREFIX)) {
        return { id: source, moduleSideEffects: false };
      }
      return null;
    },
    async load(id) {
      if (id === ICONS_INDEX_PATH) {
        await ensureLoaded();
        return { code: barrelCode, moduleSideEffects: false };
      }
      if (id.startsWith(VIRTUAL_ICON_PREFIX)) {
        await ensureLoaded();
        const nodeKey = id.slice(VIRTUAL_ICON_PREFIX.length);
        const node = iconNodes[nodeKey];
        if (!node) throw new Error(`splitIcons: unknown virtual icon "${nodeKey}"`);
        return {
          code: `import { createIcon } from ${JSON.stringify(CREATE_ICON_PATH)};\nexport const icon = createIcon(${JSON.stringify(node)});\n`,
          moduleSideEffects: false,
        };
      }
      return null;
    },
  };
}

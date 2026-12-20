import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { localSearchAdapters } from './searchLocal.js';

// Static adapters declared in search.js (ADAPTERS), alongside the local ones.
const STATIC_ADAPTER_ICONS = ['Brain', 'Cpu', 'Package', 'History', 'HeartPulse', 'Video'];

// The names ⌘K can render, read from the client map so the two cannot drift apart silently.
async function clientIconNames() {
  const source = await readFile(fileURLToPath(new URL('../../client/src/lib/searchSourceIcons.js', import.meta.url)), 'utf8');
  const body = source.match(/export const SEARCH_SOURCE_ICONS = \{([^}]*)\}/)?.[1] ?? '';
  return body.split(',').map((name) => name.trim()).filter(Boolean);
}

describe('⌘K search source icons', () => {
  it('resolves every search adapter icon in the client icon map', async () => {
    const known = new Set(await clientIconNames());
    expect(known.size).toBeGreaterThan(10);
    const icons = [...STATIC_ADAPTER_ICONS, ...localSearchAdapters((text) => text).map((adapter) => adapter.icon)];
    expect(icons.filter((icon) => !known.has(icon))).toEqual([]);
  });

  it('keeps Story Builder on the Wand2 icon the client maps', async () => {
    const storyBuilder = localSearchAdapters((text) => text).find((adapter) => adapter.id === 'storyBuilder');
    expect(storyBuilder.icon).toBe('Wand2');
    expect(await clientIconNames()).toContain('Wand2');
  });
});

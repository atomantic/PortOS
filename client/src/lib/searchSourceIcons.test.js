import { describe, it, expect } from 'vitest';
import { SEARCH_SOURCE_ICONS } from './searchSourceIcons.js';
import { localSearchAdapters } from '../../../server/services/searchLocal.js';

// Static adapters declared in server/services/search.js (ADAPTERS), which cannot be imported
// here without loading every server service.
const STATIC_ADAPTER_ICONS = ['Brain', 'Cpu', 'Package', 'History', 'HeartPulse', 'Video'];

describe('⌘K search source icons', () => {
  it('resolves every server search adapter icon', () => {
    const icons = [...STATIC_ADAPTER_ICONS, ...localSearchAdapters((text) => text).map((adapter) => adapter.icon)];
    expect(icons.filter((icon) => !SEARCH_SOURCE_ICONS[icon])).toEqual([]);
  });

  it('gives Story Builder the Wand2 icon', () => {
    const storyBuilder = localSearchAdapters((text) => text).find((adapter) => adapter.id === 'storyBuilder');
    expect(SEARCH_SOURCE_ICONS[storyBuilder.icon]).toBe(SEARCH_SOURCE_ICONS.Wand2);
  });
});

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { NAV_COMMANDS_WITH_SEARCH } from '../../../server/lib/navSearchMetadata.js';
import { precompute, rankCommands, scoreCommand } from './paletteCommandRanking.js';

const score = (query, label, metadata) => scoreCommand(precompute({ label, ...metadata }), query, query.split(' '));

describe('palette command ranking', () => {
  it('matches initials or their prefix and requires at least two letters', () => {
    expect(score('cos', 'Chief of Staff')).toBe(110);
    expect(score('mv', 'Music Video Storyboard')).toBe(110);
    expect(score('cs', 'Chief of Staff')).toBe(0);
    expect(score('fts', 'Final Task')).toBe(0);
  });

  it('applies the edit budget to each query word and keeps higher tiers intact', () => {
    expect(score('bak', 'Back')).toBe(0);
    expect(score('bakc', 'Back')).toBe(120);
    expect(score('blender', 'Calender')).toBe(0);
    expect(score('calender', 'Blender')).toBe(120);
    expect(score('modles three', 'Three.js Models')).toBe(120);
    expect(score('modles three missing', 'Three.js Models')).toBe(0);
    expect(score('models three', 'Three.js Models')).toBe(202);
    expect(score('search', 'Search')).toBe(1000);
    expect(score('app', 'Apps')).toBe(799);
    expect(score('obsidian', 'Notes', { aliases: ['obsidian'] })).toBe(750);
    expect(score('calendar', 'Agenda', { section: 'Calendar' })).toBe(150);
    expect(score('layout', 'Dashboard', { keywords: ['layout'] })).toBe(300);
  });

  it('finds Messages config from its chat bridge keywords', () => {
    const config = NAV_COMMANDS_WITH_SEARCH.find((command) => command.id === 'nav.messages.config');
    expect(rankCommands([precompute(config)], 'slack', ['slack'], 8)).toMatchObject([{ command: { id: 'nav.messages.config' }, score: 300 }]);
  });

  it('scores a keystroke across 340 commands in under 2 ms', () => {
    const sampleSize = 340;
    const navigation = NAV_COMMANDS_WITH_SEARCH.slice(0, sampleSize);
    const extra = Array.from({ length: sampleSize - navigation.length }, (_, index) => ({
      label: `Example Calendar Action ${index}`, section: 'Benchmark', aliases: ['alternate-action'],
    }));
    const commands = [...navigation, ...extra].map(precompute);
    const keystroke = () => rankCommands(commands, 'calender', ['calender'], 8);
    for (let run = 0; run < 100; run += 1) keystroke();
    const elapsed = Array.from({ length: 101 }, () => {
      const start = performance.now();
      keystroke();
      return performance.now() - start;
    }).sort((left, right) => left - right);

    expect(elapsed[50]).toBeLessThan(2);
  });
});

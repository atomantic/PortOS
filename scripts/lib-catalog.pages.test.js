/**
 * Page and area lookups of the module catalog over a fixed set of pages.
 *
 * The app's own pages get new names and move between areas all the time, and none of that is a fault of the catalog.
 */
import { expect, it, vi } from 'vitest';
import { runCli } from './lib-catalog.js';

vi.mock('../server/lib/navSearchMetadata.js', () => ({
  NAV_COMMANDS_WITH_SEARCH: [
    { id: 'nav.home', path: '/', section: 'Main', label: 'Home' },
    { id: 'nav.mail.config', path: '/mail/config', section: 'Letters', label: 'Config', aliases: ['mail-config'], keywords: ['pigeon post'] },
    { id: 'nav.garden.config', path: '/garden/config', section: 'Outdoors', label: 'Config' },
    { id: 'nav.garden.seed-lists', path: '/garden/seed-lists', section: 'Outdoors', label: 'Seed Lists' },
    { id: 'nav.garden.settings', path: '/garden/settings', section: 'Outdoors', label: 'Settings' },
    { id: 'nav.garden.age', path: '/garden/age', section: 'Outdoors', label: 'Age' },
  ],
}));
vi.mock('../server/lib/featureAreas.js', () => {
  const FEATURE_AREAS = [
    { id: 'mail', label: 'Mail', codeGlobs: ['server/services/messages/**'] },
    { id: 'garden', label: 'Garden', codeGlobs: ['server/services/garden/**', 'client/src/components/garden/**'] },
    { id: 'settings-core', label: 'Install Settings', codeGlobs: ['server/services/settings.js'] },
  ];
  const getFeatureArea = (id) => FEATURE_AREAS.find((area) => area.id === id) ?? null;
  return {
    FEATURE_AREAS,
    getFeatureArea,
    areaForNavPath: (path) => getFeatureArea(path.split('/')[1]),
    areasForFile: (file) => FEATURE_AREAS.filter(({ codeGlobs }) => codeGlobs.some((glob) => file.startsWith(glob.replace('**', '')))),
  };
});
vi.mock('../server/lib/apiRouteGraph.js', () => ({
  getApiRouteCatalog: () => ({ routes: [
    { mountPath: '/api/garden', sources: ['server/services/garden/routes.js'] },
    { mountPath: '/api/mail', sources: ['server/services/messages/routes.js'] },
  ] }),
}));

const run = async (...args) => {
  const out = [];
  const status = await runCli(args, { log: (line) => out.push(line), error: (line) => out.push(line) });
  return { status, lines: out.join('\n').split('\n') };
};

const GARDEN = [
  'garden — Garden',
  'Nav:', '  /garden/config — Config', '  /garden/seed-lists — Seed Lists', '  /garden/settings — Settings', '  /garden/age — Age',
  'Routes:', '  /api/garden — server/services/garden/routes.js',
  'Code globs:', '  server/services/garden/**', '  client/src/components/garden/**',
  'Also uses:', '  (none)', 'Docs:', '  (none)',
];
const MAIL_CONFIG = 'nav.mail.config — /mail/config — Letters — Config — area: mail';

it('lists every page, or those whose label, section, alias or keyword holds all the words', async () => {
  const all = await run('--nav');
  expect(all.status).toBe(0);
  expect(all.lines).toHaveLength(6);
  expect(all.lines).toEqual(expect.arrayContaining(['nav.home — / — Main — Home — area: none', MAIL_CONFIG]));
  expect(await run('--nav', 'config', 'LETTERS')).toEqual({ status: 0, lines: [MAIL_CONFIG] });
  expect(await run('--nav', 'pigeon')).toEqual({ status: 0, lines: [MAIL_CONFIG] });
});

it.each([
  ['its id', 'garden'], ['the path of a page', '/garden/seed-lists'], ['the label of a page', 'Seed Lists'],
  ['a page label written with hyphens', 'seed-lists'],
  ['a page label that is only part of a word in the files of another area', 'Age'],
])('prints the pages, routes and code of an area by %s', async (_, query) => {
  expect(await run('--area', query)).toEqual({ status: 0, lines: GARDEN });
});

const HINT = 'Run --area alone to list all feature areas.';
it.each([
  ['a label that pages of two areas share', 'Config', ['mail — Mail', 'garden — Garden']],
  ['a page label that is also a word of another area', 'settings', ['garden — Garden', 'settings-core — Install Settings']],
  ['a word that only the files of several areas hold', 'services', ['mail — Mail', 'garden — Garden', 'settings-core — Install Settings']],
])('lists the candidates for %s', async (_, query, areas) => {
  expect(await run('--area', query)).toEqual({ status: 1, lines: [...areas, HINT] });
});

it('finds an area by the nav alias of a page', async () => {
  const result = await run('--area', 'mail-config');
  expect(result.status).toBe(0);
  expect(result.lines[0]).toBe('mail — Mail');
});

it('lists the pages that hold every word of a label no area carries', async () => {
  expect(await run('--area', 'letters pigeon')).toEqual({ status: 1, lines: [MAIL_CONFIG, HINT] });
});

it('lists every area without a query', async () => {
  expect(await run('--area')).toEqual({ status: 0, lines: ['garden — Garden', 'mail — Mail', 'settings-core — Install Settings'] });
});

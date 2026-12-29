import { MORSE_MODE_IDS } from './morseModes.js';
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';
import {
  NAV_COMMANDS,
  SECTION_DOMAIN,
  SECTION_FEATURE,
  getNavCommandForPath,
  getNavPageForPath,
  getNavSectionForPath,
  getPageNavTabs,
  getSectionNavGroups,
  getSectionNavTabForPath,
  getSectionNavTabs,
} from './navManifest.js';
import {
  NAV_COMMANDS_WITH_SEARCH,
  NAV_SEARCH_METADATA,
  getNavAliasMap,
  resolveNavCommand,
} from './navSearchMetadata.js';
import { INSTANCE_FEATURE_IDS, NAV_DOMAIN_IDS } from './instanceFeatureRegistry.js';
import { PORTOS_APP_ID } from './appIdentity.js';
import { LOCAL_MODEL_ENGINES, TABS, WORKSPACES } from './ui/copyGlossary.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

// Maps URL prefix → how to extract the page's own tab set from its source. Each
// page validates the :tab/:section param against this list, so the nav manifest
// must agree. Two source shapes are left:
//   kind 'section' — the header exports a generated `TABS` list sourced from
//                   the nav manifest; `section` identifies the manifest group.
//   kind 'switch' — the page has no tab array; its tabs are a `switch (<switchVar>)`
//                   render-dispatch plus the `{ <switchVar> = '<id>' }` destructuring
//                   default (POST). Reading the switch directly means the guard
//                   can't drift from a parallel constant; inner subtab branches
//                   (`if (subtab === 'x')`) aren't cases, so drill-downs are excluded.
// Every OTHER tabbed page now derives its tab list from `getPageNavTabs(group)`
// (#6365, #6383), so the manifest is the one registry and there is nothing left
// to scrape — each page's own test file asserts its presentation map covers
// every manifest tab in its `tabGroup` instead.
const TABBED_PAGES = [
  { prefix: '/settings', section: 'Settings', file: 'client/src/components/settings/SettingsTabsHeader.jsx', kind: 'section', constName: 'TABS' },
  { prefix: '/models', section: 'Models', file: 'client/src/components/models/ModelsTabsHeader.jsx', kind: 'section', constName: 'TABS' },
  // POST's morse tab has routed `:mode` sub-pages (/post/morse/copy|send) and the
  // memory tab has the Elements study sub-page (/post/memory/elements) plus its
  // own routed practice modes — none are top-level switch cases, so declare their
  // sources so the guard covers them in both directions (nav ↔ real sub-page).
  // Adding an entry flows automatically. `parent` may itself be a multi-segment
  // path, which is how the two-deep Elements modes are declared.
  { prefix: '/post', file: 'client/src/components/meatspace/tabs/PostTab.jsx', kind: 'switch', switchVar: 'tab',
    nestedIdSources: [
      { parent: 'morse', ids: MORSE_MODE_IDS },
      { parent: 'memory', file: 'client/src/components/meatspace/tabs/PostTab.jsx', constName: 'MEMORY_SUBROUTES' },
      { parent: 'memory/elements', file: 'client/src/components/meatspace/post/trainerModes.js', constName: 'ELEMENTS_PRACTICE_MODES' },
      { parent: 'wordplay', file: 'client/src/components/meatspace/post/WordplayTrainer.jsx', constName: 'GAME_MODES' },
      { parent: 'rhetoric', file: 'client/src/components/meatspace/post/trainerModes.js', constName: 'RHETORIC_MODES' },
      { parent: 'progress', file: 'client/src/components/meatspace/post/PostProgress.jsx', constName: 'PROGRESS_SUBROUTES' },
    ] },
];

// Pull the inner text of `export const <constName> = [ … ];` (requiring `export`
// also asserts the constant stays importable — a forgotten `export` fails loudly).
// The terminator is line-anchored (`^];`) so a NESTED array literal can't close the
// block early and silently truncate the guard to the entries above it; a nested
// literal formatted with its own `];` at column 0 still would, but no source does.
function extractConstArrayBlock(src, constName) {
  const block = src.match(new RegExp(`export const ${constName}\\s*=\\s*\\[([\\s\\S]*?)^\\];`, 'm'));
  if (!block) throw new Error(`No exported ${constName} array found`);
  return block[1];
}

// The `case '…':` labels of a `switch (<switchVar>) { … }` block. Assumes the
// file's `switch (<switchVar>)` is the only one (cases are read to EOF); a second
// switch would loudly fold its cases in rather than fail silently. The case regex
// is line-anchored (`^\s*case`, multiline) so a `case '…':` inside a comment
// (`// case 'x':`) or string can't be counted as a real renderer case.
function extractSwitchCases(src, switchVar) {
  const block = src.match(new RegExp(`switch\\s*\\(\\s*${switchVar}\\s*\\)\\s*\\{([\\s\\S]*)`));
  if (!block) throw new Error(`No switch (${switchVar}) found`);
  return [...block[1].matchAll(/^\s*case\s+['"]([^'"]+)['"]\s*:/gm)].map((m) => m[1]);
}

// The tab ids a `switch (<switchVar>)` render-dispatch serves, plus the
// destructuring default (`{ <switchVar> = '<id>' }`) — the tab with no explicit case.
function extractSwitchTabs(src, switchVar) {
  const def = src.match(new RegExp(`\\b${switchVar}\\s*=\\s*['"]([^'"]+)['"]`));
  if (!def) throw new Error(`No destructuring default for "${switchVar}" found`);
  return [def[1], ...extractSwitchCases(src, switchVar)];
}

// The `id:` values of an exported `[{ id: '<slug>', … }]` const array, used to
// pull routed sub-page ids (e.g. morse's copy/send MODES) out of another file.
function extractConstIds(filePath, constName) {
  const src = fs.readFileSync(filePath, 'utf8');
  const block = extractConstArrayBlock(src, constName);
  return [...block.matchAll(/id:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

// The set of absolute tab paths a page serves under its own prefix.
function extractTabPaths(filePath, { kind, switchVar, prefix, section, nestedIdSources }) {
  const nested = (nestedIdSources || []).flatMap(({ parent, file, constName: c, ids }) =>
    (ids ?? extractConstIds(path.join(REPO_ROOT, file), c)).map((id) => `${prefix}/${parent}/${id}`));
  if (kind === 'switch') {
    const src = fs.readFileSync(filePath, 'utf8');
    return [...extractSwitchTabs(src, switchVar).map((id) => `${prefix}/${id}`), ...nested];
  }
  return [...getSectionNavTabs(section).map((tab) => tab.to), ...nested];
}

describe('navManifest — shape invariants', () => {
  it('every command has id, path, label, section', () => {
    for (const cmd of NAV_COMMANDS) {
      expect(cmd.id).toBeTruthy();
      expect(cmd.path).toMatch(/^\//);
      expect(cmd.label).toBeTruthy();
      expect(cmd.section).toBeTruthy();
    }
  });

  it('ids are unique', () => {
    const ids = NAV_COMMANDS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('every section is one of the approved sidebar group labels', () => {
    const ALLOWED_SECTIONS = new Set([
      'Main', 'Apps', 'Brain', 'Calendar', 'Chief of Staff', 'Comms', 'Create',
      'Dev Tools', 'Goals', 'Health', 'Models', 'Settings', 'Identity', WORKSPACES.brainTraining.label,
    ]);
    const bad = NAV_COMMANDS.filter((c) => !ALLOWED_SECTIONS.has(c.section));
    expect(bad.map((c) => `${c.id}:${c.section}`)).toEqual([]);
  });

  it('omits aliases and keywords from cold-load NAV_COMMANDS and maintains 1:1 ID parity with NAV_SEARCH_METADATA', () => {
    for (const cmd of NAV_COMMANDS) {
      expect(cmd.aliases, `${cmd.id} leaked aliases`).toBeUndefined();
      expect(cmd.keywords, `${cmd.id} leaked keywords`).toBeUndefined();
    }
    expect(Object.keys(NAV_SEARCH_METADATA)).toEqual(NAV_COMMANDS.map((c) => c.id));
    for (const [id, meta] of Object.entries(NAV_SEARCH_METADATA)) {
      expect(Array.isArray(meta.aliases) && meta.aliases.length > 0, `${id} aliases`).toBe(true);
      if (meta.keywords !== undefined) {
        expect(Array.isArray(meta.keywords) && meta.keywords.length > 0, `${id} keywords`).toBe(true);
      }
    }
  });

  it('every parentPath references a declared command path', () => {
    const commandPaths = new Set(NAV_COMMANDS.map((c) => c.path));
    const parentPaths = NAV_COMMANDS.filter((c) => c.parentPath).map((c) => c.parentPath);
    expect(parentPaths.length).toBeGreaterThan(0);
    expect(parentPaths.every((p) => commandPaths.has(p))).toBe(true);

    const casting = NAV_COMMANDS.find((c) => c.id === 'nav.create.casting');
    const environments = NAV_COMMANDS.find((c) => c.id === 'nav.create.environments');
    const objects = NAV_COMMANDS.find((c) => c.id === 'nav.create.objects');
    expect(casting?.parentPath).toBe('/catalog');
    expect(environments?.parentPath).toBe('/catalog');
    expect(objects?.parentPath).toBe('/catalog');
  });

  it('keeps every /media child inside the media tabGroup and redirects retired media routes', () => {
    const mediaChildren = NAV_COMMANDS.filter((c) => c.parentPath === '/media');
    expect(mediaChildren.length).toBeGreaterThan(0);
    for (const child of mediaChildren) {
      expect(child.tabGroup, `${child.id} should be a media tab`).toBe('media');
    }

    for (const promotedId of [
      'nav.create.creative-director',
      'nav.create.music-video',
      'nav.create.storyboards',
    ]) {
      const cmd = NAV_COMMANDS.find((c) => c.id === promotedId);
      expect(cmd?.parentPath, `${promotedId} should be a top-level Create tool`).toBeUndefined();
    }
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.creative-commission')?.parentPath).toBe('/creative-director');

    const runway = NAV_COMMANDS.find((c) => c.id === 'nav.media.runway');
    expect(runway?.path).toBe('/media/video?backend=runway');
    expect(runway?.previousPaths).toContain('/media/runway');

    const gallery = NAV_COMMANDS.find((c) => c.id === 'nav.media.gallery');
    expect(gallery?.path).toBe('/media/history?view=gallery');
    expect(gallery?.previousPaths).toContain('/media/gallery');

    const history = NAV_COMMANDS.find((c) => c.id === 'nav.media.history');
    expect(history?.tabLabel).toBe('Library');

    const songbook = NAV_COMMANDS.find((c) => c.id === 'nav.brain.songbook');
    expect(songbook?.section).toBe('Create');
    expect(songbook?.previousPaths).toContain('/brain/songbook');
    const songbookImport = NAV_COMMANDS.find((c) => c.id === 'nav.brain.songbook.import');
    expect(songbookImport?.section).toBe('Create');
    expect(songbookImport?.previousPaths).toContain('/brain/songbook/import');
  });
});

describe('navManifest — persistent mind dashboard', () => {
  it.each(['mind-tools', 'persistent-mind-tools', 'tools-access'])(
    'opens the embedded tools panel for the %s alias',
    (alias) => {
      expect(resolveNavCommand(alias)?.path).toBe('/cos/mind?panel=tools');
    },
  );

  it('maps both former Mind Tools routes onto the embedded tools panel', () => {
    const tools = NAV_COMMANDS.find((command) => command.id === 'nav.cos.mind-tools');
    expect(tools?.previousPaths).toEqual(['/cos/tools', '/cos/mind/tools']);
  });
});

describe('nav contract — generated section child navigation', () => {
  const headers = [
    ['Settings', 'client/src/components/settings/SettingsTabsHeader.jsx'],
    ['Models', 'client/src/components/models/ModelsTabsHeader.jsx'],
  ];

  it.each(headers)('%s header reads its tabs from navManifest', (section, file) => {
    const source = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
    expect(source).toMatch(new RegExp(`getSectionNavTabs\\(['"]${section}['"]\\)`));
  });

  it('keeps moved Providers and Usage destinations in the Models child nav', () => {
    expect(getSectionNavTabs('Models').filter((tab) => ['providers', 'usage'].includes(tab.id))).toEqual([
      { id: 'providers', label: 'Providers', to: '/ai/presets', navGroup: 'Connect' },
      { id: 'usage', label: 'Usage', to: '/devtools/usage', navGroup: 'Operate' },
    ]);
    expect(getSectionNavTabs('Settings').some((tab) => tab.id === 'providers')).toBe(false);
  });

  it('keeps Models groups and destinations in the design order', () => {
    expect(getSectionNavGroups('Models').map(({ label, tabs }) => [label, tabs.map((tab) => tab.label)])).toEqual([
      ['Connect', ['AI Services', 'Fallbacks', 'Harnesses', 'Providers', 'Runtimes']],
      ['Evaluate', ['Comparison', 'Performance', 'Playground']],
      ['Library', ['3D', 'Embeddings', 'LoRAs', 'Media', 'Model Library']],
      ['Operate', ['Status', 'Subscriptions', 'Usage']],
      ['Policies', ['Abuse Guard', 'Code Reviewers', 'Decision Classifiers']],
    ]);
  });

  it('groups every Settings tab into the five design sections with General first', () => {
    expect(getSectionNavGroups('Settings').map(({ label, tabs }) => [label, tabs.map((tab) => tab.label)])).toEqual([
      ['System', ['General', 'Backup', 'Database', 'Features', 'Software']],
      ['Access', ['API Access', 'Credentials', 'Security', 'Sharing']],
      ['Agents', ['AI Assignments', 'Autofixer', 'Orchestration Profiles', 'Prompts']],
      ['Integrations', ['MortalLoom', 'Telegram', 'Voice']],
      ['Media', ['House Rules']],
    ]);
    expect(getSectionNavTabs('Settings')[0]).toMatchObject({ id: 'general', label: 'General', navGroup: 'System' });
    expect(getSectionNavTabs('Settings').every((tab) => tab.navGroup)).toBe(true);
  });

  it.each([
    ['cos', ['Operations', 'Diagnostics', 'Planning', 'Intelligence']],
    ['brain', ['Capture', 'Knowledge', 'Sources', 'System']],
    ['meatspace', ['Vitals', 'Habits', 'Biomarkers', 'Data']],
    ['media', ['Generate', 'Tools', 'Library']],
    ['digital-twin', ['Profile', 'Sources', 'Assessment', 'Presence', 'Legacy']],
    ['post', ['Practice', 'Tracking', 'Trainers']],
    ['calendar', ['Calendar', 'Review', 'Manage']],
    ['messages', ['Messages', 'Manage']],
  ])('assigns every %s page tab a manifest navGroup in %j', (tabGroup, expectedGroups) => {
    const tabs = getPageNavTabs(tabGroup);
    expect(tabs.length).toBeGreaterThan(0);
    expect(tabs.every((tab) => Boolean(tab.navGroup))).toBe(true);
    expect([...new Set(tabs.map((tab) => tab.navGroup).filter(Boolean))]).toEqual(expectedGroups);
  });

  it('exposes each decision classifier under its Models sidebar parent without extra section tabs', () => {
    const parentPath = '/models/decision-classifiers';
    const children = NAV_COMMANDS.filter(command => command.parentPath === parentPath);
    expect(children.map(command => command.label)).toEqual([
      LOCAL_MODEL_ENGINES.jev.name,
      LOCAL_MODEL_ENGINES['laya-mlx'].name,
      LOCAL_MODEL_ENGINES['embedding-head'].name,
    ]);
    for (const child of children) {
      expect(getNavCommandForPath(child.path)?.id).toBe(child.id);
      expect(getSectionNavTabForPath('Models', child.path)?.id).toBe('decision-classifiers');
    }
  });

  it('resolves a promoted drill-down as itself instead of its LLM parent', () => {
    expect(getSectionNavTabForPath('Models', '/models/llms/abuse')).toMatchObject({ id: 'abuse', label: 'Abuse Guard' });
    expect(getNavCommandForPath('/models/decision-classifiers/jev')).toMatchObject({ path: '/models/decision-classifiers/jev', label: LOCAL_MODEL_ENGINES.jev.name });
    expect(getSectionNavTabForPath('Models', '/models/training/dataset-abc')).toBeUndefined();
  });

  it.each([
    ['/ai/presets', 'Models'],
    ['/ai/presets/example-provider', 'Models'],
    ['/ai/presets/new', 'Models'],
    ['/devtools/usage', 'Models'],
    ['/models/llms/abuse', 'Models'],
    ['/models/llms-runtimes', 'Models'],
    ['/settings/general', 'Settings'],
    ['/prompts', 'Settings'],
  ])('resolves %s to the %s section', (pathname, section) => {
    expect(getNavSectionForPath(pathname)).toBe(section);
  });
});

// Feature gating hides a page from the ⌘K palette and the sidebar. A typo in a
// `feature` tag would silently gate on a flag nothing can ever turn on, hiding
// the page on every install with no other symptom.
// Runtimes (#7414) was the LLMs page's default VIEW before it became a sibling
// tab. Every way a user reaches it — the tab bar, ⌘K, voice, and the bookmark
// they still hold on the old pill — has to keep landing on the same page.
describe('nav contract — Models → Runtimes', () => {
  it('is a Models section tab at its canonical path', () => {
    expect(getSectionNavTabs('Models')).toContainEqual({ id: 'llms-runtimes', label: 'Runtimes', to: '/models/llms-runtimes', navGroup: 'Connect' });
  });

  it.each(['runtimes', 'llm runtimes', 'local runtimes', 'llama server'])(
    'resolves the spoken name %j to the Runtimes page',
    (spoken) => {
      expect(resolveNavCommand(spoken)?.path).toBe('/models/llms-runtimes');
    },
  );

  // Splitting the page must not steal the catalog's own names: both surfaces
  // start Ollama, so "ollama" staying on LLMs is a decision, not an accident.
  it.each(['llms', 'ollama', 'lm studio'])('leaves %j on the LLMs catalog page', (spoken) => {
    expect(resolveNavCommand(spoken)?.path).toBe('/models/llms');
  });

  // Two pages in this section are about "runtimes". Before #7414 a bare
  // "runtimes" landed on the image-to-3D page by suffix match, because nothing
  // else claimed the word; the local model servers are what a user asking for
  // runtimes means, so the exact alias wins it now. The 3D page keeps every
  // qualified form — losing those WOULD be a regression, and the fuzzy matcher
  // makes that a silent one.
  it('gives a bare "runtimes" to the model servers', () => {
    expect(resolveNavCommand('runtimes')?.path).toBe('/models/llms-runtimes');
  });

  it.each(['3d runtimes', 'image to 3d runtimes'])('keeps %j on the image-to-3D page', (spoken) => {
    expect(resolveNavCommand(spoken)?.path).toBe('/models/3d');
  });
});

// Readiness copy names the page it links to instead of repeating a breadcrumb,
// so a page move re-words every hint. A helper that silently returned null (or
// the parent's name) would put the neutral fallback wording on every card.
describe('getNavPageForPath', () => {
  it.each([
    ['/models/llms', 'Models → Model Library', 'Model Library'],
    ['/models/llms-runtimes', 'Models → Runtimes', 'Runtimes'],
    // Longest-match: a drill-down names itself, not the tab that hosts it.
    ['/models/llms/abuse', 'Models → Abuse Guard', 'Abuse Guard'],
  ])('names %s as %s', (pathname, breadcrumb, label) => {
    expect(getNavPageForPath(pathname)).toMatchObject({ breadcrumb, label, section: 'Models' });
  });

  it('names the section once when the page label repeats it', () => {
    expect(getNavPageForPath('/cos/config')).toMatchObject({ breadcrumb: 'Chief of Staff → Config', label: 'Chief of Staff Config' });
    expect(getNavPageForPath('/messages/config').breadcrumb).toBe('Comms → Config');
  });

  it('returns null for a path no command declares, so callers can drop the clause', () => {
    expect(getNavPageForPath('/not-a-nav-path')).toBeNull();
    expect(getNavPageForPath(null)).toBeNull();
    expect(getNavPageForPath('/')).toBeNull();
  });
});

describe('nav contract — instance-feature gating', () => {
  it('every gated entry names a registered instance feature', () => {
    const navFeatureIds = [...new Set(NAV_COMMANDS.map((c) => c.feature).filter(Boolean))].sort();
    const unknown = navFeatureIds.filter((id) => !INSTANCE_FEATURE_IDS.includes(id));
    expect(unknown).toEqual([]);
  });

  // SECTION_FEATURE keys on the DISPLAY label, so renaming a section would
  // un-gate it silently — and every other assertion here would still pass,
  // because they filter on that same label and would simply match nothing.
  it('every SECTION_FEATURE key is a live section carrying that gate', () => {
    for (const [section, featureId] of SECTION_FEATURE) {
      const inSection = NAV_COMMANDS.filter((c) => c.section === section);
      expect(inSection.length, `no commands in section "${section}"`).toBeGreaterThan(0);
      expect(INSTANCE_FEATURE_IDS, `unregistered feature "${featureId}"`).toContain(featureId);
      expect(inSection.every((c) => c.feature === featureId)).toBe(true);
    }
  });

  it('every SECTION_DOMAIN key is a live section carrying a registered nav domain', () => {
    for (const [section, domainId] of SECTION_DOMAIN) {
      const inSection = NAV_COMMANDS.filter((c) => c.section === section);
      expect(inSection.length, `no commands in section "${section}"`).toBeGreaterThan(0);
      expect(NAV_DOMAIN_IDS, `unregistered nav domain "${domainId}"`).toContain(domainId);
      expect(inSection.every((c) => c.domain === domainId)).toBe(true);
    }
    expect([...SECTION_DOMAIN.values()].sort()).toEqual([...NAV_DOMAIN_IDS].sort());
  });

  it('gates the DataDog and JIRA feature pages', () => {
    const byId = Object.fromEntries(NAV_COMMANDS.map((c) => [c.id, c.feature]));
    expect(byId['nav.devtools.datadog']).toBe('datadog');
    expect(byId['nav.devtools.jira']).toBe('jira');
    expect(byId['nav.devtools.jira-reports']).toBe('jira');
  });

  it('gates the Eidoverse host page on its installed feature', () => {
    const command = NAV_COMMANDS.find((entry) => entry.id === 'nav.eidoverse');
    expect(command).toMatchObject({ path: '/eidoverse', feature: 'eidoverse' });
  });

  // Comms feature group (#40): iMessage, Signal, X and Stacker News join
  // FaceTime Audio under the `comms` group. Nav gating stays
  // per-entry (unlike Health's whole-section SECTION_FEATURE gate) because
  // Comms holds ungated siblings — Inbox, Drafts, Contacts.
  it('gates the iMessage, Signal, X and Stacker News pages on their own instance features', () => {
    const byId = Object.fromEntries(NAV_COMMANDS.map((c) => [c.id, c.feature]));
    expect(byId['nav.messages.imessage']).toBe('imessage');
    expect(byId['nav.messages.imessage-settings']).toBe('imessage');
    expect(byId['nav.messages.signal']).toBe('signal');
    expect(byId['nav.x']).toBe('x');
    expect(byId['nav.stacker-news']).toBe('stacker-news');
    // Contacts spans both networks (and every other message source) so it stays
    // ungated even though it lives in the same Comms section.
    expect(byId['nav.messages.contacts']).toBeUndefined();
    expect(byId['nav.messages.inbox']).toBeUndefined();
  });

  it('gates the complete Health section and MortalLoom settings', () => {
    const byId = Object.fromEntries(NAV_COMMANDS.map((c) => [c.id, c.feature]));
    expect([...SECTION_FEATURE]).toContainEqual(['Health', 'health']);
    expect(NAV_COMMANDS.filter((c) => c.section === 'Health').every((c) => c.feature === 'health')).toBe(true);
    expect(byId['nav.settings.mortalloom']).toBe('health');
  });

  it('leaves ungated pages untagged by feature and keeps core shell pages free of domain gates', () => {
    const gated = NAV_COMMANDS.filter((c) => c.feature).map((c) => c.id);
    const domainGated = NAV_COMMANDS.filter((c) => c.domain).map((c) => c.id);
    expect(gated).toContain('nav.devtools.jira');
    expect(gated).not.toContain('nav.dashboard');
    expect(gated).not.toContain('nav.devtools.image-clean');
    for (const coreId of ['nav.dashboard', 'nav.review-hub', 'nav.apps', 'nav.goals', 'nav.settings.general', 'nav.settings.features']) {
      expect(gated).not.toContain(coreId);
      expect(domainGated).not.toContain(coreId);
    }
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.devtools.image-clean')).toMatchObject({
      path: '/devtools/image-clean',
      section: 'Dev Tools',
      domain: 'devtools',
      navGroup: 'Utilities',
    });
  });

  it('separates Dev Tools consumer utilities into Utilities and groups Create direct destinations', () => {
    const utilityIds = [
      'nav.ambient',
      'nav.devtools.image-clean',
      'nav.security',
      'nav.uploads',
      'nav.devtools.video-download',
    ];
    for (const id of utilityIds) {
      expect(NAV_COMMANDS.find((c) => c.id === id)?.navGroup, id).toBe('Utilities');
    }
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.devtools.github')?.navGroup).toBe('Developer');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.shell')?.navGroup).toBe('Developer');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.devtools.processes')?.navGroup).toBe('Developer');

    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.film')?.navGroup).toBe('Production');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.game')?.navGroup).toBe('Production');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.start-story')?.navGroup).toBe('Writing');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.start-story')?.parentPath).toBeUndefined();
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.writers-room')?.navGroup).toBe('Writing');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.catalog')?.navGroup).toBe('Media');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.media')?.navGroup).toBe('Media');

    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.authors')?.parentPath).toBe('/writers-room');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.voice-studio')?.parentPath).toBe('/catalog');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.mood-boards')?.parentPath).toBe('/catalog');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.explorer')?.parentPath).toBe('/catalog');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.world-builder')?.parentPath).toBe('/3d');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.rounds')?.parentPath).toBe('/music');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.brain.songbook')?.parentPath).toBe('/music');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.tabletop')?.parentPath).toBe('/game');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.decks')?.parentPath).toBe('/game');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.media.sprites')?.parentPath).toBe('/game');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.creative-commission')?.parentPath).toBe('/creative-director');
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.create.creative-commission')?.navGroup).toBeUndefined();
  });

  it('disambiguates duplicate Graph labels inside Brain and repeated Config/Timeline labels', () => {
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.brain.graph')).toMatchObject({ label: 'Memory Graph', tabLabel: 'Graph' });
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.wiki.graph')).toMatchObject({ label: 'Wiki Graph', tabLabel: 'Graph' });

    const brainLabels = NAV_COMMANDS.filter((c) => c.section === 'Brain').map((c) => c.label);
    expect(new Set(brainLabels).size).toBe(brainLabels.length);

    expect(NAV_COMMANDS.filter((c) => c.label === 'Config')).toEqual([]);
    expect(NAV_COMMANDS.filter((c) => c.label === 'Timeline')).toEqual([]);
  });

  it.each([
    ['chief of staff config', '/cos/config'],
    ['chief of staff timeline', '/cos/schedule/timeline'],
    ['memory graph', '/brain/graph'],
    ['brain timeline', '/timeline'],
    ['training config', '/post/config'],
    ['brain training config', '/post/config'],
    ['brain songbook', '/songbook'],
  ])('reaches a renamed or moved page by saying %j', (spoken, path) => {
    expect(resolveNavCommand(spoken)?.path).toBe(path);
  });

  // Sidebar rows now derive path, label, section and feature directly from this
  // array. The former Layout source-scrape parity guards are intentionally gone:
  // there is no second structural declaration left for them to compare.
});

describe('resolveNavCommand — fuzzy matching', () => {
  it('omits the retired Flows destination from searchable navigation and voice resolution', () => {
    expect(NAV_COMMANDS_WITH_SEARCH.find((command) => command.path === '/devtools/flows')).toBeUndefined();
    expect(resolveNavCommand('integration-flows')?.path).not.toBe('/devtools/flows');
  });

  it('disambiguates security settings from the security camera monitor', () => {
    const settings = NAV_COMMANDS_WITH_SEARCH.find((command) => command.id === 'nav.settings.security');
    const camera = NAV_COMMANDS_WITH_SEARCH.find((command) => command.id === 'nav.security');

    expect(settings).toMatchObject({
      path: '/settings/security',
      label: 'Security',
    });
    expect(camera).toMatchObject({
      path: '/security',
      label: 'Security Camera',
      keywords: ['camera', 'webcam', 'microphone', 'audio level', 'feed'],
    });
    expect(resolveNavCommand('security')).toMatchObject({
      path: '/settings/security',
      command: { id: 'nav.settings.security' },
    });
    expect(resolveNavCommand('security camera')).toMatchObject({
      path: '/security',
      command: { id: 'nav.security' },
    });
  });

  it('resolves every declared alias to its owning command', () => {
    for (const command of NAV_COMMANDS_WITH_SEARCH) {
      for (const alias of command.aliases || []) {
        const hit = resolveNavCommand(alias);
        expect(hit?.path, alias).toBe(command.path);
        expect(hit?.command?.id, alias).toBe(command.id);
        expect(command.aliases, alias).toContain(hit?.matched);
      }
    }
  });

  it('resolves a spoken "<section> <label>" to that page, not the section default', () => {
    expect(resolveNavCommand('Chief of Staff Agents')).toMatchObject({ path: '/cos/agents', matched: 'Chief of Staff Agents' });
    expect(resolveNavCommand('brain daily log')?.path).toBe('/brain/daily-log');
    expect(resolveNavCommand('chief of staff tasks')?.path).toBe('/cos/tasks');
    // A declared alias spelled the same way keeps precedence.
    expect(resolveNavCommand('create music video')?.path).toBe('/music-video?new=project');
    expect(resolveNavCommand('synth demo')?.path).toBe('/music/daw/code/synth?demo=1');
    expect(resolveNavCommand('music code')?.path).toBe('/music/daw/code');
    expect(resolveNavCommand('strudel')?.path).toBe('/music/daw/code/strudel');
  });

  it('resolves section-alias + page phrases (e.g. "digital twin personas") to that page', () => {
    expect(resolveNavCommand('digital twin personas')).toMatchObject({
      path: '/digital-twin/personas',
      matched: 'digital twin personas',
    });
    expect(resolveNavCommand('digital twin time capsule')?.path).toBe('/digital-twin/export?mode=time-capsule');
    expect(resolveNavCommand('communication style')?.path).toBe('/digital-twin/voice');
    expect(resolveNavCommand('longevity')?.path).toBe('/goals/longevity');

    const dtCommands = NAV_COMMANDS.filter((c) => c.path.startsWith('/digital-twin/') && !c.path.includes('?'));
    expect(dtCommands.length).toBeGreaterThan(0);
    for (const cmd of dtCommands) {
      const segment = cmd.path.replace('/digital-twin/', '');
      const phrase = `digital twin ${segment.replace(/-/g, ' ')}`;
      expect(resolveNavCommand(phrase)?.path, phrase).toBe(cmd.path);
    }

    // Leaf aliases on nested paths (e.g. "tasks" -> /cos/tasks) are not rewritten as section roots.
    expect(resolveNavCommand('tasks agents')?.path).not.toBe('/cos/agents');
  });

  it('resolves exact alias', () => {
    expect(resolveNavCommand('dashboard')?.path).toBe('/');
    expect(resolveNavCommand('tasks')?.path).toBe('/cos/tasks');
    expect(resolveNavCommand('goals')?.path).toBe('/goals/list');
  });

  it('resolves the Catalog settings phrase to the feature-local drawer', () => {
    expect(resolveNavCommand('catalog settings')?.path).toBe('/catalog?settings=1');
  });

  it('resolves every canonical System Resources section name', () => {
    expect(resolveNavCommand('system resources')?.path).toBe('/system-resources/overview');
    expect(resolveNavCommand('active queues')?.path).toBe('/system-resources/queues');
  });

  it('resolves the folded Model Resources aliases to Models → Status', () => {
    // The Dev Tools model-inventory page folded into /models/status (#4728),
    // which already answered "what is resident right now". Its aliases moved with
    // it rather than being dropped — a user who says "model resources" or
    // "downloaded models" must still land on the inventory, not nowhere.
    expect(resolveNavCommand('model resources')?.path).toBe('/models/status');
    expect(resolveNavCommand('downloaded models')?.path).toBe('/models/status');
  });

  it('resolves the moved model-management pages to their Models paths', () => {
    // Media models, LoRAs and embeddings moved out of Create and
    // Settings (#4728); retired training now lands in maintenance. Active command ids are opaque and
    // persisted, so paths prove the move actually landed.
    expect(resolveNavCommand('media models')?.path).toBe('/models/media');
    expect(resolveNavCommand('loras')?.path).toBe('/models/loras');
    expect(resolveNavCommand('lora training')?.path).toBe('/models/loras');
    expect(resolveNavCommand('embeddings')?.path).toBe('/models/embeddings');
    expect(resolveNavCommand('prompt guard')?.path).toBe('/models/llms/abuse');
    expect(resolveNavCommand('abuse-guard')?.path).toBe('/models/llms/abuse');
  });

  it('resolves Universe Builder to the /universes index path', () => {
    // Promoted out of /media/universe-builder; renamed to /universes when the
    // list/table index landed (command id stays nav.create.universe-builder).
    // Nav alias must follow.
    const hit = resolveNavCommand('universe builder');
    expect(hit?.path).toBe('/universes');
    expect(hit?.command?.id).toBe('nav.create.universe-builder');
  });

  it('resolves World Builder to its own page, not Universes', () => {
    for (const said of ['world builder', 'worldbuilder', 'World Builder']) {
      expect(resolveNavCommand(said)?.path).toBe('/world-builder');
    }
  });

  it('resolves bare "health" to System Resources (the retired CoS Health tab lives on there; meatspace keeps meatspace-health)', () => {
    // The CoS Health tab was retired (#21492); its supervisor checks moved to
    // System Resources → Overview. MeatSpace's health tab is still reachable
    // via the explicit `meatspace-health` alias.
    expect(resolveNavCommand('health')?.path).toBe('/system-resources/overview');
    expect(resolveNavCommand('cos-health')?.path).toBe('/system-resources/overview');
    expect(resolveNavCommand('meatspace-health')?.path).toBe('/meatspace/health');
  });

  it('prefers the longest matching alias in endsWith/includes tiers', () => {
    // Multi-word voice phrasings like "take me to meatspace health" normalize
    // to "take-me-to-meatspace-health" and match BOTH `-health` and
    // `-meatspace-health` in the endsWith tier. The resolver picks the longest
    // candidate so the user reaches the more specific page.
    expect(resolveNavCommand('take me to meatspace health')?.path).toBe('/meatspace/health');
    expect(resolveNavCommand('meatspace health')?.path).toBe('/meatspace/health');
    // The bare "health" input still resolves to System Resources (exact alias tier).
    expect(resolveNavCommand('take me to health')?.path).toBe('/system-resources/overview');
  });

  it.each([
    ['series continuity', '/pipeline/continuity-bible'],
    ['voice fingerprint', '/pipeline/voice-fingerprint'],
    ['prose export', '/pipeline/export'],
  ])('resolves "%s" to its own series tool route', (query, path) => {
    expect(resolveNavCommand(query)?.path).toBe(path);
  });

  it('reserves the series index path for the Series Pipeline command', () => {
    expect(NAV_COMMANDS.filter(({ path }) => path === '/pipeline').map(({ id }) => id))
      .toEqual(['nav.create.pipeline']);
  });

  it('resolves "pipeline" to the new Create Pipeline page (not CoS Workflow)', () => {
    // The `pipeline` alias used to belong to /cos/workflow; the new dedicated
    // Pipeline page owns it now. CoS Workflow keeps `pipeline` as a keyword.
    const hit = resolveNavCommand('pipeline');
    expect(hit?.path).toBe('/pipeline');
    expect(hit?.command?.id).toBe('nav.create.pipeline');
  });

  it('resolves multi-word voice phrasings that end on a known page', () => {
    // "take me to the tasks page" → normalized "take-me-to-the-tasks-page"
    // → the resolver's "key contained in norm" tier picks up "tasks" via the
    // trailing token fallback (tail = "page" doesn't match, then substring
    // "tasks" is present in the normalized input).
    expect(resolveNavCommand('chief of staff tasks')?.path).toBe('/cos/tasks');
    expect(resolveNavCommand('cos tasks')?.path).toBe('/cos/tasks');
  });

  it('is case- and punctuation-insensitive', () => {
    expect(resolveNavCommand('BRAIN.')?.path).toBe('/brain/inbox');
    expect(resolveNavCommand('Review Hub!')?.path).toBe('/review');
  });

  it('returns null for unknown pages', () => {
    expect(resolveNavCommand('this-page-does-not-exist')).toBeNull();
    expect(resolveNavCommand('')).toBeNull();
    expect(resolveNavCommand(null)).toBeNull();
  });

  it('surfaces the matched alias for logging/telemetry', () => {
    const hit = resolveNavCommand('pm2');
    expect(hit?.matched).toBe('pm2');
    expect(hit?.path).toBe('/devtools/processes');
  });
});

describe('nav contract — tabbed pages match their tab constants', () => {
  for (const page of TABBED_PAGES) {
    const { prefix, file } = page;
    describe(prefix, () => {
      // The nav manifest paths owned by this page: exactly `<prefix>` (a default
      // section served at the bare prefix, e.g. /sharing → buckets) or anything
      // under `<prefix>/`. Compare on the bare path so deep-link query/hash
      // variants (e.g. /media/image?settings=1) normalize first.
      const hasNestedSources = (page.nestedIdSources || []).length > 0;
      const navPaths = NAV_COMMANDS
        .filter((c) => {
          const barePath = c.path.split(/[?#]/)[0];
          if (page.section) {
            return c.section === page.section
              && (c.tabId || (hasNestedSources && (barePath === prefix || barePath.startsWith(`${prefix}/`))));
          }
          return barePath === prefix || barePath.startsWith(`${prefix}/`);
        })
        .map((c) => c.path.split(/[?#]/)[0]);

      // Read inside it() bodies (not at describe time) so a moved/renamed source
      // file surfaces as a focused test failure rather than aborting the entire
      // suite during Vitest's collection phase.
      it('every nav manifest path resolves to a real page tab', () => {
        const tabPaths = new Set(extractTabPaths(path.join(REPO_ROOT, file), page));
        const orphans = navPaths.filter((p) => !tabPaths.has(p));
        expect(orphans).toEqual([]);
      });

      it('every page tab is reachable via the nav manifest', () => {
        const tabPaths = extractTabPaths(path.join(REPO_ROOT, file), page);
        const navSet = new Set(navPaths);
        const missing = tabPaths.filter((p) => !navSet.has(p));
        expect(missing).toEqual([]);
      });
    });
  }
});

// Settings is the one tabbed page whose child-nav wrapper and render dispatch
// live in separate files: `Settings.jsx`'s `switch (activeTab)`. A tab added to
// the manifest but forgotten in the switch would silently render the default
// `general` view, and a `case` with no manifest entry would be an orphan
// reachable only by URL. The nav↔header guard above can't see the switch; this
// pins manifest↔switch parity. Standalone pages such as Prompts are intentionally
// outside the /settings switch and therefore are not part of this comparison.
describe('nav contract — Settings tab bar header ↔ page switch parity', () => {
  const SETTINGS_PAGE = 'client/src/pages/Settings.jsx';

  // Header tab ids that live under /settings/<id> (cross-links already filtered
  // by the generated section list). Require the trailing slash so a hypothetical
  // bare `/settings` index entry cannot surface as a cryptic empty tab id.
  const headerTabIds = () => getSectionNavTabs('Settings')
    .map((tab) => tab.to)
    .filter((p) => p.startsWith('/settings/'))
    .map((p) => p.slice('/settings/'.length));

  const switchCaseIds = () => extractSwitchCases(
    fs.readFileSync(path.join(REPO_ROOT, SETTINGS_PAGE), 'utf8'), 'activeTab',
  );

  it('every Settings header tab has a renderTabContent switch case', () => {
    const cases = new Set(switchCaseIds());
    const missing = headerTabIds().filter((id) => !cases.has(id));
    expect(missing).toEqual([]);
  });

  it('every renderTabContent switch case has a Settings header tab', () => {
    const headerIds = new Set(headerTabIds());
    const orphans = switchCaseIds().filter((id) => !headerIds.has(id));
    expect(orphans).toEqual([]);
  });
});

describe('getNavAliasMap — voice-agent compatibility', () => {
  it('exposes every alias as a flat path map', () => {
    const map = getNavAliasMap();
    expect(map.dashboard).toBe('/');
    expect(map.tasks).toBe('/cos/tasks');
    expect(map.twin).toBe('/digital-twin/overview');
  });

  it('has no alias collisions (first-declared-wins guarantees deterministic resolution if any are introduced)', () => {
    const counts = {};
    for (const cmd of NAV_COMMANDS_WITH_SEARCH) {
      for (const a of (cmd.aliases || [])) counts[a] = (counts[a] || 0) + 1;
    }
    const collisions = Object.entries(counts).filter(([, n]) => n > 1);
    expect(collisions).toEqual([]);
  });
});

// ── Route ↔ nav-manifest coverage guard ────────────────────────────────────
// Parses the <Route path="…"> tree out of client/src/App.jsx and asserts every
// concrete, navigable leaf route resolves to a NAV_COMMANDS path. This catches
// the failure mode where a page is added to App.jsx (and maybe linked from
// inside another page) but never registered in the nav manifest, leaving it
// unreachable from ⌘K and voice (ui_navigate) — exactly how /local-llm/playground
// initially shipped. The shape-invariant guard above validates entry *shape*; it
// can't see a route that has no entry at all.
//
// Skipped (not destinations the manifest should cover):
//  - routes with a `:param` segment (detail/editor sub-routes; the :tab routes
//    are covered separately by the TABS contract above)
//  - redirect routes (<Navigate>, <RedirectWithSearch>, <CanonRedirect>,
//    <UniverseRouteRedirect>) — they forward to a real route, not a page
//  - container routes that only host children (their navigable destinations are
//    the child/index routes, e.g. /media's index redirects to /media/image)
//
// Routes intentionally kept out of nav go in NAV_COVERAGE_OPT_OUT with a reason;
// a second test fails if an opt-out entry goes stale (route deleted, or the path
// gained a manifest entry) so the allow-list can't quietly rot.
const APP_JSX = path.join(REPO_ROOT, 'client/src/App.jsx');

// Concrete leaf routes that render a real page but are deliberately absent from
// the nav manifest — reached via an in-page button or as a create-mode sentinel,
// not from ⌘K / voice / the sidebar.
const NAV_COVERAGE_OPT_OUT = new Map([
  ['/*', 'catch-all 404 page — reached only by an unmatched URL, never a destination'],
  ['/fableloom/join', 'scoped QR mobile join view, reached via scanned QR code with fragment credentials'],
  ['/login', 'auth gate — surfaced only when settings.secrets.auth is enabled, reached via 401 redirect'],
]);

// Element wrappers that forward to another route rather than render a page. A
// NEW redirect wrapper must be added here, or the scanner will treat it as a
// real page and (loudly, not silently) demand a nav entry for its route.
const REDIRECT_ELEMENTS = new Set(['Navigate', 'RedirectWithSearch', 'PrefixRedirect', 'CanonRedirect', 'UniverseRouteRedirect']);

// Flatten a stack of (possibly multi-segment, possibly "/") route path pieces
// into a single absolute path: ['/', 'media', 'image'] → '/media/image'.
function joinRoutePath(segments) {
  return `/${segments.flatMap((s) => s.split('/')).filter(Boolean).join('/')}`;
}

const jsxName = (node) => (node?.type === 'JSXElement' ? node.openingElement.name.name : undefined);

const findAttribute = (node, name) => node.openingElement.attributes.find((a) => a.name?.name === name);

// The string of `name="x"` or `name={'x'}`; undefined for anything computed.
function literalAttribute(node, name) {
  const value = findAttribute(node, name)?.value;
  const literal = value?.type === 'JSXExpressionContainer' ? value.expression : value;
  return literal?.type === 'StringLiteral' ? literal.value : undefined;
}

// Pre-order walk over every syntax node; `visit` returns false to skip a subtree.
function walkAst(node, visit) {
  if (!node || typeof node !== 'object' || (node.type && visit(node) === false)) return;
  for (const child of Object.values(node)) walkAst(child, visit);
}

function containsRoute(node) {
  let found = false;
  walkAst(node, (child) => { found ||= jsxName(child) === 'Route'; return !found; });
  return found;
}

// A child of <Routes>/<Route> whose routes the walk below can see. Anything else
// (`{extraRoutes}`, `<MoreRoutes />`) could declare pages out of sight.
function isReadableChild(child) {
  if (child.type === 'JSXText' || jsxName(child) === 'Route') return true;
  if (child.type === 'JSXFragment') return child.children.every(isReadableChild);
  return child.type === 'JSXExpressionContainer'
    && (child.expression.type === 'JSXEmptyExpression' || containsRoute(child.expression));
}

// Walk the <Route> elements of a route module's syntax tree. Returns:
//  - required: absolute paths of every concrete, non-redirect, non-param leaf
//    route — the set that must each have a NAV_COMMANDS entry (or an opt-out)
//  - topLevel: absolute paths of concrete leaves directly under <Routes>, rather
//    than inside a layout/container route
//  - unreadable: routes (or route children) that can't be resolved statically,
//    returned rather than skipped so the guard fails instead of losing coverage
function scanRoutes(source, base = []) {
  const required = [];
  const topLevel = [];
  const redirects = []; // { from, to } for every forwarding leaf route
  const unreadable = [];
  const all = []; // every hand-written leaf path, param routes included
  const mounts = []; // lazy domain route modules mounted under a `<prefix>/*` route
  let generatesPreviousPaths = false;

  const flag = (node, reason) => unreadable.push(`${base[0] ?? 'App'} line ${node.loc.start.line}: ${reason}`);

  // Records one <Route>; `stack` holds the path pieces of its enclosing routes.
  function readRoute(node, stack) {
    const routePath = literalAttribute(node, 'path');
    const elementValue = findAttribute(node, 'element')?.value;
    const element = elementValue?.type === 'JSXExpressionContainer' ? elementValue.expression : undefined;
    const elementName = jsxName(element);
    const isLeaf = !node.children.some(containsRoute);

    // A domain module's own unmatched-URL fallback, not a destination.
    if (base.length > 0 && routePath === '*') return;
    // `<Route path="x/*" element={<XRoutes />} />` mounts a lazy domain module; its
    // routes are scanned from the module file (scanAppRoutes), not as a leaf here.
    if (isLeaf && routePath?.endsWith('/*') && /\wRoutes$/.test(elementName)) {
      mounts.push({ prefix: routePath.slice(0, -2), component: elementName });
      return;
    }
    // The one generated route: a redirect per NAV_COMMANDS[].previousPaths entry.
    if (elementName === 'PreviousPathRedirect') { generatesPreviousPaths = true; return; }

    if (node.openingElement.attributes.some((a) => a.type === 'JSXSpreadAttribute')) return flag(node, 'spread attributes');
    if (routePath === undefined && findAttribute(node, 'path')) return flag(node, 'non-literal path');
    // A container is a layout wrapper: its children resolve against its path, but
    // the wrapper itself needs no manifest entry.
    if (!isLeaf) return;
    if (routePath === undefined && !findAttribute(node, 'index')) return flag(node, 'leaf with neither path nor index');

    // An index route resolves to its parent's path (e.g. the `/` index = Dashboard).
    const absolute = joinRoutePath(routePath === undefined ? stack : [...stack, routePath]);
    if (stack.length === base.length) topLevel.push(absolute);
    all.push(absolute);

    // Redirects are recorded rather than dropped: a moved page's old path has to
    // keep landing somewhere, and that is only assertable if the scanner reports
    // where each forwarding route points. `to` is a plain string, or a template
    // literal whose only interpolation is the PortOS app id
    // (`/apps/${PORTOS_APP_ID}/submodules`). A `from`-only wrapper (CanonRedirect)
    // records nothing rather than a bogus target.
    if (REDIRECT_ELEMENTS.has(elementName)) {
      const toValue = findAttribute(element, 'to')?.value;
      const template = toValue?.expression?.type === 'TemplateLiteral' ? toValue.expression : undefined;
      const to = template
        ? source.slice(template.start + 1, template.end - 1).replace('${PORTOS_APP_ID}', PORTOS_APP_ID)
        : literalAttribute(element, 'to');
      if (to) redirects.push({ from: absolute, to, element: elementName });
      return;
    }

    if (absolute.split('/').some((s) => s.startsWith(':'))) return; // param route
    required.push(absolute);
  }

  function visit(tree, stack) {
    walkAst(tree, (node) => {
      const name = jsxName(node);
      if (name !== 'Route' && name !== 'Routes') return true;
      for (const child of node.children) {
        if (!isReadableChild(child)) flag(child, `unreadable child of <${name}>`);
      }
      if (name === 'Routes') return true;
      readRoute(node, stack);
      const inner = [...stack, literalAttribute(node, 'path') ?? ''];
      for (const child of node.children) visit(child, inner);
      return false;
    });
  }
  visit(parse(source, { sourceType: 'module', plugins: ['jsx'] }), [...base]);

  return { required: [...new Set(required)], topLevel: [...new Set(topLevel)], all: [...new Set(all)], redirects, unreadable, generatesPreviousPaths, mounts };
}

// App.jsx plus the lazy domain route modules (client/src/routes/*Routes.jsx) it
// mounts, merged into one scan so splitting a domain out changes nothing here.
function scanAppRoutes() {
  const app = scanRoutes(fs.readFileSync(APP_JSX, 'utf8'));
  for (const { prefix, component } of app.mounts) {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'client/src/routes', `${component}.jsx`), 'utf8');
    const mod = scanRoutes(source, [prefix]);
    for (const key of ['required', 'topLevel', 'all', 'redirects', 'unreadable']) app[key].push(...mod[key]);
  }
  app.required = [...new Set(app.required)];
  app.all = [...new Set(app.all)];
  return app;
}

describe('nav coverage — every navigable App.jsx route has a manifest entry', () => {
  // Query string / hash on a manifest path (e.g. /media/image?settings=1) is a
  // deep-link variant of a real route; compare on the bare path.
  const navPaths = new Set(NAV_COMMANDS.map((c) => c.path.split(/[?#]/)[0]));
  const scan = scanAppRoutes();
  const routePaths = new Set(scan.required);

  it('could read every <Route>', () => {
    expect(scan.unreadable).toEqual([]);
  });

  it('reads routes however the source is laid out, and reports ones it cannot', () => {
    const source = `
      const routes = (
        <Routes>
          <Route
            path="/"
            element={<Layout />}
          >
            <Route index element={<Home />} />
            {/* a comment */}
            <Route
              path="new-page"
              element={<NewPage />}
            /><Route path="old" element={<Navigate to={\`/apps/\${PORTOS_APP_ID}\`} />} />
            <Route path={dynamic} element={<Page />} />
            {hidden}
          </Route>
        </Routes>
      );`;
    const fixture = scanRoutes(source);
    expect(fixture.required).toEqual(['/', '/new-page']);
    expect(fixture.redirects).toEqual([{ from: '/old', to: `/apps/${PORTOS_APP_ID}`, element: 'Navigate' }]);
    expect(fixture.unreadable).toEqual([
      'App line 15: unreadable child of <Route>',
      'App line 14: non-literal path',
    ]);
  });

  it('follows each lazy domain route module mounted from App.jsx', () => {
    // Without this the guard would silently stop covering every split-out domain.
    expect(scan.mounts.length).toBeGreaterThanOrEqual(10);
    expect(scan.required).toEqual(expect.arrayContaining(['/devtools/dashboard', '/pipeline', '/ai/fleet']));
  });

  it('each concrete leaf <Route> resolves to a NAV_COMMANDS path (or an opt-out)', () => {
    const uncovered = [...routePaths]
      .filter((p) => !navPaths.has(p) && !NAV_COVERAGE_OPT_OUT.has(p));
    expect(uncovered).toEqual([]);
  });

  it('registers the seven create and import routes for palette and voice navigation', () => {
    expect([...navPaths].filter((p) => [
      '/apps/create', '/ai/presets/new', '/ai/services/new', '/feature-agents/create',
      '/creative-commission/new', '/songbook/import', '/universes/new',
    ].includes(p))).toHaveLength(7);
  });

  it('keeps the hosted audience join route outside the chrome layout', () => {
    // The hosted audience shell owns a full dynamic viewport and must not be
    // nested under Layout's shorter overflow-hidden main (#5499).
    expect(scan.topLevel).toContain('/fableloom/join');
  });

  // Every page that has ever moved leaves its old path behind in bookmarks, in
  // stale ⌘K history, and in links other installs' peers may hold. A move that
  // forgets the redirect 404s all of them, and nothing else in this file would
  // notice — the coverage guard above only looks at where routes point NOW.
  //
  // Declaring a previous path IS its redirect: App.jsx maps NAV_COMMANDS'
  // `previousPaths` into redirect routes, and App.routes.test.jsx renders each one
  // to prove where it lands (record id, query and hash carried). What a render
  // can't show is a hand-written <Route> for the same path competing with it.
  it('generates the previous-path redirects instead of hand-writing them', () => {
    expect(scan.generatesPreviousPaths).toBe(true);
    const declared = new Set(NAV_COMMANDS.flatMap((c) => c.previousPaths || []));
    expect(scan.all.filter((p) => declared.has(p))).toEqual([]);
  });

  // The redirects are only as good as the declarations, and the field is easy
  // to simply not add. Pin the moves already made so deleting
  // a `previousPaths` entry fails here rather than silently shrinking coverage.
  it('still declares the previous paths of the pages already moved', () => {
    const declared = new Set(NAV_COMMANDS.flatMap((c) => c.previousPaths || []));
    const missing = [
      '/video/generate',
      '/imessage/:chatKey',
      '/devtools/agents',
      '/media/threejs',
      '/media/threejs/:id',
      '/create/media',
      '/create/story',
      '/settings/local-llm',   // #4736 — Local LLM management left Settings
      '/models/llms/runtimes', // #7414 — Runtimes left the LLMs pill bar for its own tab
      '/media/models',         // #4728 — the rest of model management left Create/Settings/Dev Tools
      '/media/loras',
      '/media/training',
      '/media/training/:datasetId',
      '/models/training',
      '/models/training/:recordId',
      '/settings/embeddings',
      '/system-resources/models',
      // The dataset workbench was its own deep-linkable path, and a bookmark into
      // one dataset breaks just as silently as the index.
      // #7567 — /ai became /ai/presets and the Backend Connections drawer
      // became the Services view; a stored pin or bookmark on either must land.
      '/ai',
      '/ai/connections',
      '/ai/connections/:connectionId',
      // The rest of the moves App.jsx already redirected but nothing declared.
      // A pinned sidebar row is a STORED route path, so an undeclared move made
      // the pin stop resolving and vanish on the next update — the client reads
      // these to map a stored path onto where its page lives now.
      '/openworld', '/city',              // retired OpenWorld routes
      '/devtools/submodules',
      '/devtools/runs',
      '/settings/contacts',
      '/settings/signal',
      '/settings/catalog',
      '/imessage',
      '/system-health',
      '/datadog',
      '/jira',
      '/image-gen',
      '/video-gen',
      '/media-history',
      '/annotate', '/annotate/:mediaKey',
      '/media/sprites', '/media/sprites/:id',
      '/media/3d', '/media/3d/:id',
      '/media/creative-director', '/media/creative-director/:id/:tab',
      '/media/music-video', '/media/music-video/:projectId',
      '/media/universe-builder', '/media/universe-builder/:universeId',
      '/universe-builder', '/universe-builder/:universeId',
    ].filter((p) => !declared.has(p));
    expect(missing).toEqual([]);
  });

  // A redirect that forwards to a path nothing serves is a 404 with extra steps.
  it('every redirect lands on a real route or nav destination', () => {
    const known = new Set([...routePaths, ...navPaths]);
    const dangling = scan.redirects
      // A RELATIVE target (`to="overview"`) resolves against its own route, so it
      // has no absolute path to look up — /feature-agents/:id → overview and the
      // two pipeline/story tab defaults are all this shape.
      .filter((r) => r.to.startsWith('/'))
      .map((r) => ({ ...r, bare: r.to.split(/[?#]/)[0] }))
      // A param route can't be enumerated by path, so accept any target whose
      // parent segment is served (e.g. /models/training covers the :datasetId
      // drill-down the PrefixRedirect rebases onto).
      .filter(({ bare }) => !known.has(bare)
        && !known.has(bare.split('/').slice(0, -1).join('/')))
      .map((r) => `${r.from} → ${r.to}`);
    expect(dangling).toEqual([]);
  });

  it('opt-out list has no stale entries', () => {
    // A stale opt-out is one whose route no longer exists, or that has since
    // gained a manifest entry (so it should just be removed from the allow-list).
    const stale = [...NAV_COVERAGE_OPT_OUT.keys()]
      .filter((p) => !routePaths.has(p) || navPaths.has(p));
    expect(stale).toEqual([]);
  });
});

// The POST Practice Library (`/post/explore`) is a page of hard-coded deep links
// into every POST test surface — the one place a user can browse what exists.
// A typo or a renamed mode there produces a card that opens a blank tab, and
// nothing else in the app would notice. Every link it ships must therefore be a
// path the nav manifest already registers, which is also what makes each of
// those surfaces reachable from ⌘K and voice.
describe('nav contract — POST Practice Library links are registered destinations', () => {
  const CATALOG_FILES = [
    // Owns DRILL_PRACTICE_LINKS — where most catalog cards get their href, so
    // scanning only the catalog would leave the DERIVED half unguarded.
    'client/src/components/meatspace/post/constants.js',
    'client/src/components/meatspace/post/practiceCatalog.js',
    'client/src/components/meatspace/post/PracticeLibrary.jsx',
    'client/src/components/meatspace/post/PostSessionLauncher.jsx',
    'client/src/components/meatspace/post/BrowseCatalogLink.jsx',
    // The sidebar gets its POST launcher path and saved destination icons here.
    'client/src/lib/navPresentation.js',
  ];
  const navPaths = new Set(NAV_COMMANDS.map((c) => c.path));

  for (const file of CATALOG_FILES) {
    it(`${file} links only at registered POST paths`, () => {
      const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
      // Both quote styles: JS object values use single quotes, JSX `to="…"` uses
      // double. Route PARAMS (`:id`) are excluded — those are dynamic detail
      // routes that deliberately carry no manifest entry.
      const links = [...src.matchAll(/['"](\/post\/[^'"${}]*)['"]/g)]
        .map((m) => m[1])
        .filter((p) => !p.includes(':'));
      expect(links.length).toBeGreaterThan(0);
      const unregistered = [...new Set(links)].filter((p) => !navPaths.has(p));
      expect(unregistered).toEqual([]);
    });
  }
});

it('routes video browsing and production aliases to Creative Director', () => {
  expect(resolveNavCommand('video').path).toBe('/creative-director');
  expect(resolveNavCommand('browse-video').path).toBe('/creative-director');
  expect(resolveNavCommand('generate-video').path).toBe('/media/video');
  expect(resolveNavCommand('create-video').path).toBe('/creative-director');
  expect(resolveNavCommand('video-production').path).toBe('/creative-director');
});

describe('nav contract — centralized UI copy consistency', () => {
  it('aligns section labels, workspace tabs, and primary labels with ui/copyGlossary', () => {
    expect(SECTION_FEATURE.get(WORKSPACES.brainTraining.label)).toBe('post');
    expect(SECTION_FEATURE.has('POST')).toBe(false);
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.devtools.processes')?.tabLabel).toBe(TABS.processesPm2);
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.models.llms.jev')?.label).toBe(LOCAL_MODEL_ENGINES.jev.name);
    expect(NAV_COMMANDS.find((c) => c.id === 'nav.models.laya-mlx')?.label).toBe(LOCAL_MODEL_ENGINES['laya-mlx'].name);

    const forbidden = /\b(POST|CoS|GSD|PM2|Jev|Laya-MLX)\b/;
    const bad = NAV_COMMANDS.filter(
      (c) => forbidden.test(c.section) || forbidden.test(c.label) || (c.tabLabel && forbidden.test(c.tabLabel)),
    );
    expect(bad.map((c) => `${c.id}:${c.section}:${c.label}:${c.tabLabel || ''}`)).toEqual([]);
  });

  it('keeps sidebar workspace labels and icons aligned across navPresentation and SidebarNav', () => {
    const navPresentationSrc = fs.readFileSync(path.join(REPO_ROOT, 'client/src/lib/navPresentation.js'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.join(REPO_ROOT, 'client/src/components/SidebarNav.jsx'), 'utf8');
    expect(navPresentationSrc).toContain('ui/copyGlossary.js');
    expect(sidebarSrc).toContain('ui/copyGlossary.js');
    expect(navPresentationSrc).not.toMatch(/label:\s*['"](MeatSpace|POST)['"]/);
    expect(sidebarSrc).not.toMatch(/\bPOST\s*:/);
  });

  it.each([
    ['meatspace', '/meatspace/overview'],
    ['post', '/post/launcher'],
    ['cos', '/cos/dashboard'],
    ['pm2', '/devtools/processes'],
    ['jev', '/models/decision-classifiers/jev'],
    ['laya-mlx', '/models/decision-classifiers/laya-mlx'],
  ])('keeps legacy search term "%s" resolving to %s', (term, expectedPath) => {
    expect(resolveNavCommand(term)?.path).toBe(expectedPath);
  });
});

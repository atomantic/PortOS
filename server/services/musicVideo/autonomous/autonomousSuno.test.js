import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { findFfmpeg } from '../../../lib/ffmpeg.js';

const { decode } = vi.hoisted(() => ({ decode: vi.fn(async () => ({ stdout: 'out_time_us=12000000\n' })) }));
vi.mock('../../../lib/childProcess.js', () => ({ execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: decode }) }));

vi.mock('../../../lib/ffmpeg.js', () => ({ findFfmpeg: vi.fn(async () => 'ffmpeg') }));
const help = vi.hoisted(() => ({ requestTabHelp: vi.fn(async () => {}), completeTabHelp: vi.fn(async () => {}) }));
vi.mock('../../browser/helpRequests.js', () => help);
import { markSunoSongMenu, sunoDownloadDialogSong } from '../../../lib/sunoPage.js';
import { __testing, generateSunoSong, submitSunoSongOnly } from './autonomousSuno.js';

const { submitSunoSong, sunoRenderPhase, collectSunoRenderSnapshot, SUNO_RENDER_PROBE } = __testing;

const OLD = '11111111-1111-1111-1111-111111111111';
const NEW_A = '22222222-2222-2222-2222-222222222222';
const NEW_B = '33333333-3333-3333-3333-333333333333';
const noSleep = async () => {};
const EXCLUDE = 'input[placeholder="Exclude styles"]';
const STYLES_LABELLED = 'textarea[aria-label="Styles"]:visible';
const STYLES_UNLABELLED = 'textarea:not([aria-label]):not([placeholder="Describe the sound you want"])';
const STYLES_PLACEHOLDER = 'textarea[placeholder*="style" i]';

/**
 * A just-enough Playwright page: tracks fills/clicks and exposes song links that appear after Create.
 * `options` models the Advanced form's controls (version dialog/menu, More Options, vocal gender, Max Mode radios/buttons);
 * null is an older UI that has none of them.
 */
function fakePage({ url = 'https://suno.com/create', hasForm = true, modern = true, labelled = modern, newTitleMatches = true, afterCreate = [NEW_A, NEW_B], onCreate, refusalSignals = { inspected: true, captcha: false, credits: false, signIn: false, contentPolicy: false }, options = null, render = null } = {}) {
  const fills = {};
  const actions = [];
  const events = new EventEmitter();
  let created = false;
  let dialogOpen = false;
  const stylesSelector = labelled ? STYLES_LABELLED : modern ? STYLES_UNLABELLED : STYLES_PLACEHOLDER;
  const versionControl = options ? (options.versionControl ?? (options.version !== undefined ? 'menu' : 'none')) : 'none';
  const count = (selector) => {
    if (selector === 'textarea') return hasForm ? 1 : 0;
    if ([STYLES_LABELLED, STYLES_UNLABELLED, STYLES_PLACEHOLDER].includes(selector)) return Number(selector === stylesSelector);
    if (selector === '[role="textbox"][aria-label="Lyrics editor"]') return modern ? 1 : 0;
    if (selector.startsWith(EXCLUDE)) {
      if (!options) return 0;
      if (options.expanded || selector === EXCLUDE) return 1;
      // A clipped panel retains its layout box until the toggle clears the ancestor marker.
      if (options.clipped) return Number(!selector.includes(':not(') || !selector.includes(`${options.clipped} *`));
      return Number(!selector.includes(':visible'));
    }
    if (selector === '[aria-expanded]') return options?.toggle ? 1 : 0;
    return 1;
  };
  const makeVersionTrigger = (visibleOnly = false, textFilter = null) => {
    const triggers = [];
    if (options?.hiddenVersion) triggers.push({ visible: false, popup: versionControl === 'none' ? 'dialog' : versionControl, text: () => `  ${options.hiddenVersion}  ` });
    if (versionControl === 'dialog' || versionControl === 'menu') {
      triggers.push({ visible: true, popup: versionControl, text: () => `  ${options.version}  ` });
    }
    const matching = () => triggers.filter((t) => (!visibleOnly || t.visible) && (!textFilter || textFilter.test(t.text())));
    const handle = {
      count: async () => matching().length,
      innerText: async () => {
        const found = matching()[0];
        if (!found) throw new Error('No matching version trigger');
        return found.text();
      },
      getAttribute: async (attr) => {
        const found = matching()[0];
        if (!found) return null;
        return attr === 'aria-haspopup' ? found.popup : null;
      },
      click: async () => {
        const found = matching()[0];
        if (!found) throw new Error('No matching version trigger');
        if (found.popup === 'dialog') {
          dialogOpen = true;
          actions.push('open-version-dialog');
        } else {
          actions.push('open-version-menu');
        }
      },
    };
    return {
      ...handle,
      first: () => handle,
      filter: ({ visible, hasText } = {}) => makeVersionTrigger(visibleOnly || Boolean(visible), hasText ?? textFilter),
    };
  };
  const makeOptionRow = (label) => {
    const present = options && (label === 'Vocal Gender' ? options.gender !== undefined : label === 'Max Mode' ? options.maxMode !== undefined || options.maxModeControl === 'tooltip-only' : false);
    const maxControl = label === 'Max Mode' ? (options?.maxModeControl ?? 'button') : 'button';
    const emptyHandle = { count: async () => 0, first: () => ({ click: async () => { throw new Error('No match'); }, isChecked: async () => false, getAttribute: async () => null }), locator: () => emptyHandle, filter: () => emptyHandle };
    const makeRadioHandle = (choice) => {
      const radio = {
        isChecked: async () => options.maxMode === choice,
        getAttribute: async (attr) => (attr === 'id' ? (options.maxModeRadioIds?.[choice] ?? null) : null),
        click: async () => {
          if (options.radioInputHidden) throw new Error('Radio input is visually hidden; click its label');
          if (options.maxModeClickEffective !== false) options.maxMode = choice;
          actions.push(`max-radio:${choice}`);
        },
      };
      return { count: async () => 1, first: () => radio };
    };
    const rowHandle = {
      count: async () => (present ? 1 : 0),
      locator: (subSelector) => {
        if (!present) return emptyHandle;
        const radioValueMatch = /^input\[type="radio"\]\[value="(on|off)" i\]$/i.exec(subSelector);
        if (radioValueMatch) {
          if (maxControl !== 'radio') return emptyHandle;
          const choice = radioValueMatch[1].toLowerCase();
          if (options.missingMaxChoice === choice) return emptyHandle;
          return makeRadioHandle(choice);
        }
        const wrappingLabelMatch = /^label:has\(input\[type="radio"\]\[value="(on|off)" i\]\)$/i.exec(subSelector);
        if (wrappingLabelMatch) {
          if (maxControl !== 'radio' || options.maxModeLabelStyle === 'for' || options.maxModeLabelStyle === 'none') return emptyHandle;
          const choice = wrappingLabelMatch[1].toLowerCase();
          if (options.missingMaxChoice === choice) return emptyHandle;
          const labelEl = {
            click: async () => {
              if (options.maxModeClickEffective !== false) options.maxMode = choice;
              actions.push(`max-label:${choice}`);
            },
          };
          return { count: async () => 1, first: () => labelEl };
        }
        const forLabelMatch = /^label\[for="([^"]+)"\]$/.exec(subSelector);
        if (forLabelMatch) {
          if (maxControl !== 'radio' || options.maxModeLabelStyle !== 'for') return emptyHandle;
          const id = forLabelMatch[1];
          const choice = Object.entries(options.maxModeRadioIds || {}).find(([, val]) => val === id)?.[0];
          if (!choice) return emptyHandle;
          const labelEl = {
            click: async () => {
              if (options.maxModeClickEffective !== false) options.maxMode = choice;
              actions.push(`max-for-label:${choice}`);
            },
          };
          return { count: async () => 1, first: () => labelEl };
        }
        if (subSelector === 'label') {
          if (maxControl !== 'radio' || options.maxModeLabelStyle === 'none') return emptyHandle;
          return {
            filter: ({ hasText: name } = {}) => {
              const choice = ['on', 'off'].find((c) => name?.test(c));
              if (!choice || options.missingMaxChoice === choice) return emptyHandle;
              return {
                count: async () => 1,
                first: () => ({
                  click: async () => {
                    if (options.maxModeClickEffective !== false) options.maxMode = choice;
                    actions.push(`max-label:${choice}`);
                  },
                }),
                locator: (inner) => (inner === 'input[type="radio"]' ? makeRadioHandle(choice) : emptyHandle),
              };
            },
          };
        }
        if (subSelector === 'button') {
          return {
            filter: ({ hasText: name } = {}) => {
              // In radio or tooltip-only mode, the only button in the Max Mode row is an empty info tooltip.
              if (label === 'Max Mode' && maxControl !== 'button') return emptyHandle;
              const choice = ['male', 'female', 'on', 'off'].find((c) => name?.test(c));
              if (!choice) return emptyHandle;
              const selected = () => (label === 'Vocal Gender' ? options.gender : options.maxMode) === choice;
              const btn = {
                // The current page marks the choice with data-selected; older builds with the button variant class.
                getAttribute: async (attr) => (options.attrUi
                  ? (attr === (typeof options.attrUi === 'string' ? options.attrUi : 'data-selected') ? String(selected()) : attr === 'class' ? 'hxc-btn-base hxc-btn-variant-standard-legacy' : null)
                  : attr === 'class' ? (selected() ? 'hxc-btn-base hxc-btn-variant-standard-legacy' : 'hxc-btn-base hxc-btn-variant-tertiary-legacy') : null),
                click: async () => {
                  if (label === 'Vocal Gender') {
                    options.gender = choice;
                    actions.push(`gender:${choice}`);
                  } else {
                    if (options.maxModeClickEffective !== false) options.maxMode = choice;
                    actions.push(`max:${choice}`);
                  }
                },
              };
              return { count: async () => 1, first: () => btn };
            },
          };
        }
        return emptyHandle;
      },
    };
    return { filter: ({ visible } = {}) => (visible ? { last: () => rowHandle } : { last: () => ({ count: async () => 0 }) }) };
  };
  const locator = (selector) => {
    if (selector === 'button[aria-haspopup="dialog"],button[aria-haspopup="menu"]') {
      return makeVersionTrigger(false, null);
    }
    const row = /span:text-is\("([^"]+)"\)/.exec(selector);
    if (row) return makeOptionRow(row[1]);
    const handle = {
      count: async () => count(selector),
      waitFor: async () => {},
      fill: async (v) => {
        if (!count(selector)) throw new Error(`No match for ${selector}`);
        if (selector.startsWith(EXCLUDE)) {
          if (!options.expanded) throw new Error('Cannot fill collapsed Exclude styles');
          if (options.clipped && !selector.includes(':visible')) throw new Error('Hidden Exclude styles copy');
          fills[EXCLUDE] = v;
        } else fills[selector] = v;
      },
      click: async () => {
        if (selector === '[aria-expanded]') { options.expanded = true; actions.push('more-options'); }
      },
      innerText: async () => `  ${options?.version}  `,
      getAttribute: async (attr) => (attr === 'aria-expanded' ? String(!!options?.expanded) : null),
    };
    return { ...handle, first: () => handle, filter: () => ({ ...handle, first: () => handle }) };
  };
  const makeChoiceLocator = (items, expectedRole, onPick) => {
    const build = (roles, name) => {
      const match = () => (roles.includes(expectedRole) ? items.find((entry) => name.test(entry)) : undefined);
      const item = {
        waitFor: async () => { if (!match()) throw new Error('choice timeout'); },
        click: async () => {
          const picked = match();
          if (!picked) throw new Error('choice missing');
          onPick(picked);
        },
      };
      return {
        count: async () => (match() ? 1 : 0),
        first: () => item,
        or: (other) => build([...roles, ...(other._roles || [])], name),
        _roles: roles,
      };
    };
    return build;
  };
  const button = (role, options_) => {
    if (role === 'dialog') {
      const dialogItems = () => (dialogOpen ? (options?.dialogItems || []) : []);
      const dialogRole = options?.dialogItemRole || 'button';
      const dialogHandle = {
        waitFor: async () => { if (!dialogOpen) throw new Error('dialog timeout'); },
        getByRole: (childRole, childOpts) => {
          const active = makeChoiceLocator(dialogItems(), dialogRole, (picked) => {
            const token = picked.trim().split(/\s+/)[0];
            if (options.versionClickEffective !== false) options.version = token;
            dialogOpen = false;
            actions.push(`dialog-model:${token}`);
          });
          return active([childRole], childOpts.name);
        },
      };
      return { filter: ({ visible } = {}) => (visible ? { last: () => dialogHandle } : { last: () => ({ waitFor: async () => { throw new Error('hidden'); } }) }) };
    }
    if (role === 'menuitemradio' || role === 'menuitem') {
      // Real entries read "v6 Pro Powerful. Versatile. Refined." / "v6-wild Pro Best for experimental ideas.".
      const buildMenuChoice = makeChoiceLocator(options?.menuItems || [], 'menuitemradio', (picked) => {
        const token = picked.trim().split(/\s+/)[0];
        if (options.versionClickEffective !== false) options.version = token;
        actions.push(`model:${token}`);
      });
      return buildMenuChoice([role], options_.name);
    }
    return {
      count: async () => role === 'textbox' || role === 'tab' ? (modern ? 1 : 0) : /instrumental|custom/.test(String(options_.name)) ? (modern ? 0 : 1) : 1,
      first: () => ({ click: async () => {}, fill: async v => { fills[options_.name] = v; } }),
      last: () => ({ click: async () => { created = true; actions.push('create'); onCreate?.(events); } }),
    };
  };
  return {
    fills,
    actions,
    getByText: (text) => ({
      filter: ({ visible }) => ({
        count: async () => (options && text.test('More Options') ? 1 : 0),
        first: () => ({ click: async () => {
          if (!visible) throw new Error('Hidden More Options copy');
          options.expanded = !options.expanded;
          actions.push('more-options');
        } }),
      }),
    }),
    keyboard: { press: async (key) => { if (key === 'Escape') dialogOpen = false; actions.push(`key:${key}`); } },
    on: events.on.bind(events),
    once: events.once.bind(events),
    emit: events.emit.bind(events),
    off: events.off.bind(events),
    listenerCount: events.listenerCount.bind(events),
    goto: vi.fn(async () => {}),
    bringToFront: vi.fn(async () => {}),
    url: () => url,
    locator,
    getByRole: button,
    evaluate: async (_fn, arg) => {
      if (arg && typeof arg === 'object' && arg.probe === SUNO_RENDER_PROBE) {
        return typeof render === 'function' ? render() : (render || { onSongPage: false, hasSongLink: true, clocks: ['3:21'], busyLabels: [], status: '' });
      }
      return arg === undefined ? refusalSignals : [
        ...(arg === null ? [`/song/${OLD}`] : []),
        ...(created && (arg === null || newTitleMatches) ? afterCreate.map((id) => `/song/${id}`) : []),
      ];
    },
    close: async () => {},
  };
}

describe('submitSunoSong', () => {
  const fields = { title: 'Neon Rain', style: 'synthwave', lyrics: '[verse]\nrain', instrumental: false };

  it('fills the custom form and returns only the songs that appeared after Create', async () => {
    const page = fakePage();
    const ids = await submitSunoSong(page, fields, { sleep: noSleep });
    expect(ids).toEqual([NEW_A, NEW_B]);
    expect(page.listenerCount('request')).toBe(0);
    expect(page.fills['[role="textbox"][aria-label="Lyrics editor"],textarea[placeholder*="lyrics" i]']).toBe('[verse]\nrain');
    expect(page.fills[STYLES_LABELLED]).toBe('synthwave');
    expect(page.fills['input[placeholder*="title" i]:visible']).toBe('Neon Rain');
  });

  it('leaves the lyrics empty for an instrumental song', async () => {
    const page = fakePage();
    await submitSunoSong(page, { ...fields, instrumental: true, lyrics: '' }, { sleep: noSleep });
    expect(page.fills['[role="textbox"][aria-label="Lyrics editor"],textarea[placeholder*="lyrics" i]']).toBe('');
  });

  it('does not accept unrelated workspace rows that load after Create', async () => {
    let time = 0;
    await expect(submitSunoSong(fakePage({ newTitleMatches: false }), fields, {
      sleep: noSleep, now: () => (time += 30_000),
    })).rejects.toMatchObject({ code: 'SUNO_NO_SONG' });
  });

  it('distinguishes a click with no observed POST without inventing a refusal', async () => {
    let time = 0;
    const page = fakePage({ afterCreate: [] });
    await expect(submitSunoSong(page, fields, { sleep: noSleep, now: () => (time += 30_000) }))
      .rejects.toMatchObject({ code: 'SUNO_NO_SONG', message: expect.stringContaining('trying again is safe'), context: {
        submitted: 'no',
        network: { observedPosts: 0, httpStatuses: [], failedPosts: 0, pendingPosts: 0, truncated: false },
        refusalSignals: { inspected: true, captcha: false, credits: false, signIn: false, contentPolicy: false },
      } });
    expect(page.actions).toEqual(['create']);
    expect(page.listenerCount('request')).toBe(0);
    expect(page.listenerCount('response')).toBe(0);
    expect(page.listenerCount('requestfailed')).toBe(0);
  });

  it('reports bounded HTTP/failure evidence without private URLs or response bodies', async () => {
    let time = 0;
    const request = (url) => ({ method: () => 'POST', resourceType: () => 'fetch', url: () => url });
    const page = fakePage({ afterCreate: [], refusalSignals: { inspected: true, credits: true }, onCreate: (events) => {
      events.emit('request', request('https://suno.com.attacker.example/api?token=private-token'));
      const rejected = request('https://studio-api.prod.suno.com/api/generate/?token=private-token');
      events.emit('request', rejected);
      events.emit('response', { request: () => rejected, status: () => 403, text: () => 'private-body' });
      const failed = request('https://studio-api.prod.suno.com/private-account');
      events.emit('request', failed);
      events.emit('requestfailed', failed);
      for (let i = 0; i < 20; i += 1) events.emit('request', request('https://suno.com/api'));
    } });
    const error = await submitSunoSong(page, fields, { sleep: noSleep, now: () => (time += 30_000) }).catch((err) => err);
    expect(error).toMatchObject({ code: 'SUNO_CREDITS', context: {
      submitted: 'unknown',
      network: { observedPosts: 16, httpStatuses: [403], failedPosts: 1, pendingPosts: 14, truncated: true },
      refusalSignals: { inspected: true, credits: true },
    } });
    expect(error.message).toContain('Check your Suno library first');
    expect(error.message).not.toContain('safe');
    expect(JSON.stringify({ message: error.message, context: error.context })).not.toMatch(/private-|studio-api|attacker/);
    expect(page.listenerCount('request')).toBe(0);
  });

  describe('a human check after Create', () => {
    const clock = () => { let time = 0; return { sleep: noSleep, now: () => (time += 10_000) }; };
    const checkFrame = (isVisible = true) => ({
      url: () => 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/turnstile',
      frameElement: async () => ({ isVisible: async () => isVisible }),
    });
    const withTab = (page, frames = () => []) => Object.assign(page, {
      frames,
      context: () => ({ newCDPSession: async () => ({
        send: async () => ({ targetInfo: { targetId: 'TAB1' } }),
        detach: async () => {},
      }) }),
    });
    afterEach(() => vi.clearAllMocks());

    it('asks for help once and reports SUNO_CAPTCHA when the check is still there', async () => {
      // Background GETs are not a submission.
      const page = withTab(fakePage({ afterCreate: [], onCreate: (events) => events.emit('request', {
        method: () => 'GET', resourceType: () => 'fetch', url: () => 'https://suno.com/api/feed',
      }) }), () => [checkFrame()]);
      await expect(submitSunoSong(page, fields, clock())).rejects.toMatchObject({
        code: 'SUNO_CAPTCHA', status: 409, context: { submitted: 'no' }, message: expect.stringContaining('trying again is safe'),
      });
      expect(help.requestTabHelp).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ targetId: 'TAB1' }));
      expect(help.completeTabHelp).not.toHaveBeenCalled();
      expect(page.actions).toEqual(['create']);
    });

    it('returns the songs and closes the request once the user passes the check', async () => {
      const songs = [];
      const page = withTab(fakePage({ afterCreate: songs }));
      let polls = 0;
      page.frames = () => {
        if ((polls += 1) < 3) return [checkFrame()];
        songs.push(NEW_A, NEW_B);
        return [];
      };
      await expect(submitSunoSong(page, fields, clock())).resolves.toEqual([NEW_A, NEW_B]);
      expect(help.requestTabHelp).toHaveBeenCalledOnce();
      expect(help.completeTabHelp).toHaveBeenCalledExactlyOnceWith('TAB1');
      expect(page.actions).toEqual(['create']);
    });

    it('never says a retry is safe after any request that could reach Suno', async () => {
      const page = withTab(fakePage({ afterCreate: [], onCreate: (events) => events.emit('request', {
        method: () => 'POST', resourceType: () => 'ping', url: () => 'https://studio-api.prod.suno.com/api/generate',
      }) }), () => [checkFrame()]);
      const error = await submitSunoSong(page, fields, clock()).catch((err) => err);
      expect(error).toMatchObject({ code: 'SUNO_CAPTCHA', context: { submitted: 'unknown' } });
      expect(error.message).toContain('Check your Suno library first');
      expect(error.message).not.toContain('safe');
    });

    it('ignores a hidden check frame and a challenge word in a frame query', async () => {
      const page = withTab(fakePage({ afterCreate: [] }), () => [checkFrame(false), {
        url: () => 'https://accounts.example.com/oauth?code_challenge=abc',
        frameElement: async () => ({ isVisible: async () => true }),
      }]);
      await expect(submitSunoSong(page, fields, clock())).rejects.toMatchObject({ code: 'SUNO_NO_SONG' });
      expect(help.requestTabHelp).not.toHaveBeenCalled();
    });
  });

  it.each([[true, STYLES_UNLABELLED], [false, STYLES_PLACEHOLDER]])('fills the older Styles field (Advanced: %s)', async (modern, selector) => {
    const page = fakePage({ modern, labelled: false });
    await submitSunoSong(page, fields, { sleep: noSleep });
    expect(page.fills['[role="textbox"][aria-label="Lyrics editor"],textarea[placeholder*="lyrics" i]']).toBe(fields.lyrics);
    expect(page.fills[selector]).toBe(fields.style);
  });

  it('sets the model version, exclude styles, vocal gender and Max Mode on legacy menu/button controls, opening More Options for the hidden exclude field', async () => {
    // Menu entries carry a tier and blurb; "v6" must pick "v6 Pro …", never "v6-wild Pro …". Nothing is selected yet.
    const options = { version: 'v5', menuItems: ['v6-wild Pro Best for experimental ideas.', 'v6 Pro Powerful. Versatile. Refined.', 'v5 Pro'], expanded: false, gender: null, maxMode: 'off' };
    const page = fakePage({ options });
    const ids = await submitSunoSong(page, { ...fields, excludeStyles: 'metal, screamo', vocalGender: 'female', model: 'V6', maxMode: true }, { sleep: noSleep });
    expect(ids).toEqual([NEW_A, NEW_B]);
    expect(page.actions).toEqual(['open-version-menu', 'model:v6', 'more-options', 'gender:female', 'max:on', 'create']);
    expect(page.fills['input[placeholder="Exclude styles"]']).toBe('metal, screamo');

    // Plain buttons toggle, so an already-selected choice is left alone (clicking again could deselect it).
    const chosen = fakePage({ options: { version: 'v6', menuItems: ['v6 Pro'], expanded: true, gender: 'female', maxMode: 'on' } });
    await submitSunoSong(chosen, { ...fields, vocalGender: 'female', maxMode: true, model: 'v6' }, { sleep: noSleep });
    expect(chosen.actions).toEqual(['create']);
  });

  it.each(['[inert]', '[aria-hidden="true"]'])('opens a clipped %s panel without aria-expanded before filling exclusions', async (clipped) => {
    const page = fakePage({ options: { expanded: false, clipped, gender: 'female' } });
    await submitSunoSong(page, { ...fields, excludeStyles: 'brass', vocalGender: 'female' }, { sleep: noSleep });
    expect(page.actions).toEqual(['more-options', 'create']);
    expect(page.fills[EXCLUDE]).toBe('brass');
  });

  it('selects exact model versions from the current dialog trigger versus similar versions and ignores hidden triggers', async () => {
    const dialogItems = [
      'v6.10 Pro Future',
      'v6.1-beta Pro Experimental',
      'v6.1 Pro Latest model',
      'v6-wild Pro Best for experimental ideas.',
      'v6 Pro Powerful. Versatile. Refined.',
      'v5 Pro Older',
    ];
    const pickV61 = fakePage({
      options: { versionControl: 'dialog', hiddenVersion: 'v6.1', version: 'v5', dialogItems, expanded: true },
    });
    const ids = await submitSunoSong(pickV61, { ...fields, model: 'V6.1' }, { sleep: noSleep });
    expect(ids).toEqual([NEW_A, NEW_B]);
    expect(pickV61.actions).toEqual(['open-version-dialog', 'dialog-model:v6.1', 'create']);

    // Selecting "v6" must not collide with "v6.1" or "v6-wild".
    const pickV6 = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', dialogItems, dialogItemRole: 'radio', expanded: true },
    });
    await submitSunoSong(pickV6, { ...fields, model: 'v6' }, { sleep: noSleep });
    expect(pickV6.actions).toEqual(['open-version-dialog', 'dialog-model:v6', 'create']);

    // Already matching visible dialog version is left alone without opening the dialog.
    const alreadyMatched = fakePage({
      options: { versionControl: 'dialog', hiddenVersion: 'v5', version: 'v6.1', dialogItems, expanded: true },
    });
    await submitSunoSong(alreadyMatched, { ...fields, model: 'v6.1' }, { sleep: noSleep });
    expect(alreadyMatched.actions).toEqual(['create']);
  });

  it('reads Max Mode radio inputs in both directions via associated labels and leaves already-checked radios alone', async () => {
    // Off -> On through wrapping label (visually hidden radio input cannot be clicked directly).
    const turnOn = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: false, toggle: true, maxModeControl: 'radio', maxMode: 'off', radioInputHidden: true },
    });
    await submitSunoSong(turnOn, { ...fields, maxMode: true }, { sleep: noSleep });
    expect(turnOn.actions).toEqual(['more-options', 'max-label:on', 'create']);

    // On -> Off through wrapping label.
    const turnOff = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: true, toggle: true, maxModeControl: 'radio', maxMode: 'on', radioInputHidden: true },
    });
    await submitSunoSong(turnOff, { ...fields, maxMode: false }, { sleep: noSleep });
    expect(turnOff.actions).toEqual(['max-label:off', 'create']);

    // On -> Off through explicit `for` label association.
    const forLabel = fakePage({
      options: {
        versionControl: 'dialog', version: 'v6.1', expanded: true, toggle: true,
        maxModeControl: 'radio', maxMode: 'on', maxModeLabelStyle: 'for',
        maxModeRadioIds: { on: 'max-mode-on', off: 'max-mode-off' }, radioInputHidden: true,
      },
    });
    await submitSunoSong(forLabel, { ...fields, maxMode: false }, { sleep: noSleep });
    expect(forLabel.actions).toEqual(['max-for-label:off', 'create']);

    // Already-checked radio in either direction is left alone.
    const alreadyOn = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: true, toggle: true, maxModeControl: 'radio', maxMode: 'on', radioInputHidden: true },
    });
    await submitSunoSong(alreadyOn, { ...fields, maxMode: true }, { sleep: noSleep });
    expect(alreadyOn.actions).toEqual(['create']);

    const alreadyOff = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: true, toggle: true, maxModeControl: 'radio', maxMode: 'off', radioInputHidden: true },
    });
    await submitSunoSong(alreadyOff, { ...fields, maxMode: false }, { sleep: noSleep });
    expect(alreadyOff.actions).toEqual(['create']);
  });

  it('reads the current page\'s data-selected marking, picking only unselected choices', async () => {
    // The collapsed section's fields still count as visible, so only the toggle's aria-expanded says it is shut.
    const page = fakePage({ options: { version: 'v6', menuItems: ['v6 Pro'], expanded: false, toggle: true, gender: null, maxMode: 'off', attrUi: true } });
    await submitSunoSong(page, { ...fields, vocalGender: 'male', maxMode: true }, { sleep: noSleep });
    expect(page.actions).toEqual(['more-options', 'gender:male', 'max:on', 'create']);

    const chosen = fakePage({ options: { version: 'v6', menuItems: ['v6 Pro'], expanded: true, toggle: true, gender: 'male', maxMode: 'on', attrUi: true } });
    await submitSunoSong(chosen, { ...fields, vocalGender: 'male', maxMode: true }, { sleep: noSleep });
    expect(chosen.actions).toEqual(['create']);
  });

  it('uses aria-pressed before contradictory option styling and leaves selected choices alone', async () => {
    const page = fakePage({ options: { version: 'v6', expanded: true, gender: null, maxMode: 'on', attrUi: 'aria-pressed' } });
    await submitSunoSong(page, { ...fields, vocalGender: 'female', maxMode: true }, { sleep: noSleep });
    expect(page.actions).toEqual(['gender:female', 'create']);
  });

  it('touches none of the options when the brief sets none, and clears exclusions only when asked', async () => {
    const page = fakePage({ options: { version: 'v5', menuItems: ['v5 Pro', 'v6 Pro'], expanded: false, gender: null, maxMode: 'off' } });
    await submitSunoSong(page, { ...fields, excludeStyles: null, vocalGender: null, model: null, maxMode: null }, { sleep: noSleep });
    expect(page.actions).toEqual(['create']);
    expect(page.fills).not.toHaveProperty('input[placeholder="Exclude styles"]');

    // Already on the wanted version and already expanded: no menu, no toggle; '' clears Suno's remembered draft.
    const cleared = fakePage({ options: { version: 'v6', menuItems: ['v6 Pro'], expanded: true } });
    await submitSunoSong(cleared, { ...fields, excludeStyles: '', model: 'v6' }, { sleep: noSleep });
    expect(cleared.actions).toEqual(['create']);
    expect(cleared.fills['input[placeholder="Exclude styles"]']).toBe('');
  });

  it('refuses to press Create when an explicit model or Max Mode control is missing, unselectable, or ineffective', async () => {
    // Missing model in dialog (only similar versions exist).
    const missingInDialog = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', dialogItems: ['v6.1 Pro', 'v6-wild Pro'], expanded: true },
    });
    await expect(submitSunoSong(missingInDialog, { ...fields, model: 'v6' }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      status: 502,
      context: { stage: 'verify-options', mismatches: [{ option: 'model', requested: 'v6', observed: 'v6.1' }] },
    });
    expect(missingInDialog.actions).toEqual(['open-version-dialog', 'key:Escape']);
    expect(missingInDialog.actions).not.toContain('create');

    // Missing model in legacy menu.
    const missingInMenu = fakePage({
      options: { version: 'v5', menuItems: ['v4.5 Pro', 'v5 Pro'], expanded: true, gender: null },
    });
    await expect(submitSunoSong(missingInMenu, { ...fields, model: 'v9', vocalGender: 'male' }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      context: { mismatches: [{ option: 'model', requested: 'v9', observed: 'v5' }] },
    });
    expect(missingInMenu.actions).not.toContain('create');

    // Tooltip-only Max Mode row (no radios, no On/Off buttons).
    const tooltipOnly = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: true, maxModeControl: 'tooltip-only' },
    });
    await expect(submitSunoSong(tooltipOnly, { ...fields, maxMode: true }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      context: { mismatches: [{ option: 'maxMode', requested: 'on', observed: null }] },
    });
    expect(tooltipOnly.actions).not.toContain('create');

    // Ineffective version click (trigger stays on old model after clicking dialog option).
    const ineffectiveModel = fakePage({
      options: { versionControl: 'dialog', version: 'v5', dialogItems: ['v6.1 Pro', 'v5 Pro'], versionClickEffective: false, expanded: true },
    });
    await expect(submitSunoSong(ineffectiveModel, { ...fields, model: 'v6.1' }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      context: { mismatches: [{ option: 'model', requested: 'v6.1', observed: 'v5' }] },
    });
    expect(ineffectiveModel.actions).toEqual(['open-version-dialog', 'dialog-model:v6.1']);
    expect(ineffectiveModel.actions).not.toContain('create');

    // Ineffective Max Mode radio click (radio remains unchecked after label click).
    const ineffectiveMax = fakePage({
      options: { versionControl: 'dialog', version: 'v6.1', expanded: true, maxModeControl: 'radio', maxMode: 'off', maxModeClickEffective: false },
    });
    await expect(submitSunoSong(ineffectiveMax, { ...fields, maxMode: true }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      context: { mismatches: [{ option: 'maxMode', requested: 'on', observed: 'off' }] },
    });
    expect(ineffectiveMax.actions).toEqual(['max-label:on']);
    expect(ineffectiveMax.actions).not.toContain('create');

    // Older UI with no version or Max Mode controls refuses explicit choices without pressing Create.
    const older = fakePage();
    await expect(submitSunoSong(older, { ...fields, model: 'v6', maxMode: true }, { sleep: noSleep })).rejects.toMatchObject({
      code: 'SUNO_OPTION_UNVERIFIED',
      context: {
        mismatches: [
          { option: 'model', requested: 'v6', observed: null },
          { option: 'maxMode', requested: 'on', observed: null },
        ],
      },
    });
    expect(older.actions).not.toContain('create');
  });

  it('notes the skip and still creates the song when an older UI lacks best-effort optional controls and model/Max Mode are unset', async () => {
    // An older Suno UI lacking optional exclude/gender controls is a designed skip: stdout, never stderr.
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stderr = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const older = fakePage();
      await submitSunoSong(older, { ...fields, excludeStyles: 'metal', vocalGender: 'female' }, { sleep: noSleep });
      expect(older.actions).toEqual(['create']);
      expect(log.mock.calls.map(([line]) => line)).toEqual([
        expect.stringMatching(/More Options/),
        expect.stringMatching(/Exclude styles/),
        expect.stringMatching(/Vocal Gender row/),
      ]);
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      stderr.mockRestore();
    }
  });

  it('reports a signed-out page as login-required so the run parks for the operator', async () => {
    await expect(submitSunoSong(fakePage({ hasForm: false }), fields, { sleep: noSleep })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    await expect(submitSunoSong(fakePage({ url: 'https://accounts.suno.com/sign-in' }), fields, { sleep: noSleep })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
  });
});

// Synthetic container signature; ffmpeg is mocked at its process boundary.
const wav = Buffer.from('RIFF....WAVE');
// A fake export of one song: the signature, then the id Suno stamps in the container comment.
const exportOf = (songId) => Buffer.concat([wav, Buffer.from(`made with suno; id=${songId}`)]);
// Stands in for ffprobe reading that comment: the id a file names, or null.
const readAudioSongId = async (path) => /id=([0-9a-f-]{36})/.exec((await readFile(path)).toString('latin1'))?.[1] ?? null;
const timedOut = () => Object.assign(new Error('Timeout exceeded'), { name: 'TimeoutError' });

// A song page as markSunoSongMenu reads it: its title, song links and menu buttons in document
// order. Selects by tag and one attribute test (present, =, ^=, *=), the shapes that reader uses.
function songPageDocument(nodes) {
  const els = nodes.map(([tagName, attrs = {}, textContent = '']) => {
    const el = { tagName, textContent, attrs: { ...attrs } };
    el.getAttribute = (name) => (Object.hasOwn(el.attrs, name) ? el.attrs[name] : null);
    el.setAttribute = (name, value) => { el.attrs[name] = value; };
    el.removeAttribute = (name) => { delete el.attrs[name]; };
    return el;
  });
  const matches = (el, selector) => selector.split(',').some((part) => {
    const parsed = /^\s*([a-z0-9]+)?(?:\[([\w-]+)(?:([*^]?=)'([^']*)')?\])?\s*$/i.exec(part);
    if (!parsed) return false;
    const [, tag, attr, test, value] = parsed;
    if (tag && el.tagName !== tag.toUpperCase()) return false;
    if (!attr) return true;
    const actual = el.getAttribute(attr);
    if (actual === null || !test) return actual !== null;
    return test === '=' ? actual === value : test === '^=' ? actual.startsWith(value) : actual.includes(value);
  });
  return {
    marked: () => els.filter((el) => matches(el, '[data-portos-song-menu]')),
    querySelectorAll: (selector) => els.filter((el) => matches(el, selector)),
  };
}

/**
 * The export's browser. The file it produces is an export of `exportsSong`
 * (default: the song whose menu was opened), delivered as a download event or,
 * with `landsInDir`, saved to the download folder after any `alsoLands` files.
 * `songPage` is a `songPageDocument` the real markSunoSongMenu runs against;
 * without one the page song's own menu is found. `landsOn` is the address the
 * page moves to by itself once it is open. The menu reports open on click
 * number `menuOpensOnClick`.
 */
function workflow({
  bytes = null, exportsSong = null, stalled, failure = null, ignoreSelection = false, readyAfterMs = 0, landsInDir = null,
  alsoLands = [], render = null, songPage = null, landsOn = null, menuOpensOnClick = 1, dialogSong = 'page', formatState = 'aria-pressed', staleFormatClasses = false,
} = {}) {
  const page = fakePage({ render });
  const baseRole = page.getByRole;
  const baseLocator = page.locator;
  const baseEvaluate = page.evaluate;
  const selected = new Set(['MP3', 'M4A', 'MP4 video asset']);
  const actions = [];
  const openedMenus = [];
  const imported = [];
  let savedPath;
  let exported;
  const dirFiles = [];
  const listDownloads = vi.fn(async () => ({ downloadDir: landsInDir, files: [...dirFiles] }));
  const pageSong = () => page.goto.mock.calls.map(([url]) => /\/song\/([0-9a-f-]{36})/.exec(url)?.[1]).filter(Boolean).pop();
  const land = async (name, content) => {
    await writeFile(join(landsInDir, name), content);
    dirFiles.push({ name, size: content.length, modified: '2026-01-01T00:00:00.000Z' });
  };
  const download = {
    saveAs: vi.fn(async (path) => {
      savedPath = path;
      await writeFile(path, exported);
      if (stalled === 'save') return new Promise(() => {});
    }),
    failure: vi.fn(async () => failure),
    cancel: vi.fn(async () => {}),
    delete: vi.fn(async () => {}),
  };
  page.waitForFunction = vi.fn(async (fn, arg) => {
    if (!songPage) return { jsonValue: async () => 'ready' };
    vi.stubGlobal('document', songPage);
    vi.stubGlobal('location', { href: landsOn || page.goto.mock.calls.at(-1)[0] });
    try {
      const state = fn(arg);
      if (!state) throw timedOut();
      return { jsonValue: async () => state };
    } finally {
      vi.unstubAllGlobals();
    }
  });
  page.locator = (selector) => {
    if (selector === '[data-portos-song-menu]') return { click: async () => {
      actions.push('menu');
      openedMenus.push(songPage ? songPage.marked().map((el) => el.attrs['data-song']) : [pageSong()]);
    } };
    if (selector === '[data-portos-song-menu]:not([aria-expanded="false"])') return { waitFor: async () => {
      if (openedMenus.length < menuOpensOnClick) throw timedOut();
    } };
    return baseLocator(selector);
  };
  page.evaluate = async (fn, arg) => (fn === sunoDownloadDialogSong ? dialogSong : baseEvaluate(fn, arg));
  page.getByRole = (role, options) => {
    const name = options.name;
    if (typeof name === 'string' && ['WAV', 'M4A', 'MP3', 'MP4 video asset'].includes(name)) return {
      getAttribute: async (attr) => {
        if (formatState === 'legacy' && attr === 'class') return selected.has(name) ? 'bg-foreground-primary text-background-primary' : 'other-colors';
        if (attr === formatState) return formatState === 'data-state' ? (selected.has(name) ? 'on' : 'off') : String(selected.has(name));
        // Stale classes must never override explicit semantic false.
        return attr === 'class' ? (staleFormatClasses ? 'bg-foreground-primary text-background-primary' : formatState === 'unreadable' ? 'restyled' : null) : null;
      },
      click: async () => { actions.push(name); if (ignoreSelection) return; selected.has(name) ? selected.delete(name) : selected.add(name); },
    };
    if (role === 'button' && name === 'Unlock & Download') return { isVisible: async () => true };
    if (role === 'button' && String(name) === '/^(Unlock & Download|Download)$/') return { click: async () => {
      actions.push('export');
      expect(page.listenerCount('download')).toBe(1);
      exported = bytes ?? exportOf(exportsSong ?? openedMenus.at(-1)[0]);
      if (landsInDir) {
        for (const other of alsoLands) await land(other.name, other.bytes);
        if (stalled !== 'event') await land('Example Song.wav', exported);
      } else if (stalled !== 'event') page.emit('download', download);
    } };
    if (role === 'menuitem') return { click: async ({ timeout }) => {
      actions.push(name);
      if (readyAfterMs) {
        expect(timeout).toBeGreaterThan(readyAfterMs);
        await new Promise(resolve => setTimeout(resolve, readyAfterMs));
      }
    } };
    return baseRole(role, options);
  };
  page.close = vi.fn(async () => {});
  const browser = { close: vi.fn(async () => {}) };
  const connect = vi.fn(async () => ({ browser, context: { newPage: async () => page } }));
  const importAudio = vi.fn(async (path, name) => {
    expect(name).toBe('song.wav');
    expect(await readFile(path)).toEqual(exported);
    imported.push(await readAudioSongId(path));
    return { filename: 'music-example.wav', sizeBytes: wav.length };
  });
  return {
    page, selected, actions, download, savedPath: () => savedPath, browser, connect, importAudio, listDownloads, downloadPollMs: 5,
    readAudioSongId, openedMenus, imported,
  };
}

function h(tag, attrs = {}, content = '') {
  const { hidden, ...rest } = attrs;
  const children = Array.isArray(content) ? content : [];
  return { tag, attrs: rest, children, ownText: Array.isArray(content) ? '' : String(content || ''), hidden: Boolean(hidden) };
}

// Just enough of a document for collectSunoRenderSnapshot. Selectors are the ones that reader uses.
function installDom(body, pathname) {
  const all = [];
  const match = (el, sel) => {
    if (sel === 'a[href*="/song/"]') return el.tag === 'a' && String(el.attrs.href || '').includes('/song/');
    if (sel === 'span,div,time,p') return ['span', 'div', 'time', 'p'].includes(el.tag);
    if (sel === '[role="progressbar"],[aria-busy="true"]') return el.attrs.role === 'progressbar' || el.attrs['aria-busy'] === 'true';
    if (sel === '[data-status]') return el.attrs['data-status'] != null;
    return false;
  };
  const wire = (el, parent) => {
    all.push(el);
    el.parentElement = parent;
    el.children.forEach((child) => wire(child, el));
    el.childElementCount = el.children.length;
    el.textContent = el.children.length ? el.children.map((child) => child.textContent).join('') : el.ownText;
    el.getAttribute = (name) => (Object.hasOwn(el.attrs, name) ? el.attrs[name] : null);
    el.getClientRects = () => (el.hidden ? [] : [{}]);
    el.closest = (sel) => {
      let node = el;
      while (node) {
        if (match(node, sel)) return node;
        node = node.parentElement;
      }
      return null;
    };
    el.contains = (other) => {
      let node = other;
      while (node) {
        if (node === el) return true;
        node = node.parentElement;
      }
      return false;
    };
    el.querySelectorAll = (sel) => all.filter((node) => node !== el && el.contains(node) && match(node, sel));
  };
  wire(body, null);
  const previous = { document: globalThis.document, location: globalThis.location, getComputedStyle: globalThis.getComputedStyle };
  globalThis.document = { body, querySelectorAll: (sel) => all.filter((node) => match(node, sel)) };
  globalThis.location = { pathname };
  globalThis.getComputedStyle = (el) => ({ visibility: el.hidden ? 'hidden' : 'visible' });
  return () => {
    globalThis.document = previous.document;
    globalThis.location = previous.location;
    globalThis.getComputedStyle = previous.getComputedStyle;
  };
}

describe('sunoRenderPhase', () => {
  it('treats a completed status or a positive duration as finished, and an in-progress render as not', () => {
    expect(sunoRenderPhase({ clocks: ['3:21'], busyLabels: [], status: '' })).toBe('ready');
    expect(sunoRenderPhase({ clocks: [], busyLabels: [], status: 'complete' })).toBe('ready');
    expect(sunoRenderPhase({ clocks: ['0:00'], busyLabels: [], status: '' })).toBe('pending');
    expect(sunoRenderPhase({ clocks: ['1:02'], busyLabels: ['42%'], status: 'streaming' })).toBe('pending');
    expect(sunoRenderPhase({ clocks: [], busyLabels: ['Generating'], status: '' })).toBe('pending');
    expect(sunoRenderPhase({ clocks: ['3:21'], busyLabels: [], status: 'error' })).toBe('failed');
  });

  it('takes a linked song as finished unless its page says it is still being made', () => {
    const phase = (snapshot) => sunoRenderPhase({ clocks: [], busyLabels: [], status: '', ...snapshot }, { linked: true });
    expect(phase({})).toBe('ready');
    expect(phase({ busyLabels: ['progress'] })).toBe('ready');
    expect(phase({ busyLabels: ['Generating'] })).toBe('pending');
    expect(phase({ status: 'streaming' })).toBe('pending');
    expect(phase({ status: 'error' })).toBe('failed');
  });

  it('reads only the chosen row, so a neighbour duration or a hidden generating label cannot decide it', () => {
    const body = h('div', {}, [
      h('div', { 'data-status': 'streaming' }, [
        h('a', { href: `/song/${NEW_A}` }, [h('span', {}, 'First take')]),
        h('span', {}, '42%'),
        h('span', {}, '1:02'),
      ]),
      h('div', { 'data-status': 'complete' }, [
        h('a', { href: `/song/${NEW_B}` }, [h('span', {}, 'Second take')]),
        h('span', {}, '3:21'),
        h('span', { hidden: true }, 'Generating'),
      ]),
    ]);
    const restore = installDom(body, '/create');
    try {
      const pending = collectSunoRenderSnapshot({ songId: NEW_A });
      expect(pending.clocks).toEqual(['1:02']);
      expect(pending.busyLabels).toEqual(['42%']);
      expect(pending.status).toBe('streaming');
      expect(sunoRenderPhase(pending)).toBe('pending');
      const ready = collectSunoRenderSnapshot({ songId: NEW_B });
      expect(ready.clocks).toEqual(['3:21']);
      expect(ready.busyLabels).toEqual([]);
      expect(ready.status).toBe('complete');
      expect(sunoRenderPhase(ready)).toBe('ready');
    } finally {
      restore();
    }
  });

  it('reads the song-page player clock and ignores a related song duration', () => {
    const body = h('div', {}, [
      h('div', {}, [h('span', {}, '0:00'), h('span', {}, ' / '), h('span', {}, '3:21')]),
      h('a', { href: `/song/${NEW_A}` }, [h('span', {}, '2:00')]),
    ]);
    const restore = installDom(body, `/song/${NEW_B}`);
    try {
      const snap = collectSunoRenderSnapshot({ songId: NEW_B });
      expect(snap.onSongPage).toBe(true);
      expect(snap.hasSongLink).toBe(false);
      expect(snap.clocks).toContain('3:21');
      expect(snap.clocks).not.toContain('2:00');
      expect(sunoRenderPhase(snap)).toBe('ready');
    } finally {
      restore();
    }
  });

  // Uniquely catches a related song's duration beside its link marking an unfinished song page ready.
  it('ignores a related song row whose duration sits beside its link', () => {
    const body = h('div', {}, [
      h('div', {}, [h('span', {}, '0:00')]),
      h('div', {}, [
        h('div', {}, [h('a', { href: `/song/${NEW_A}` }, [h('span', {}, 'Related take')]), h('span', {}, '2:00')]),
        h('div', {}, [h('a', { href: `/song/${OLD}` }, [h('span', {}, 'Older take')]), h('span', {}, '1:30')]),
      ]),
    ]);
    const restore = installDom(body, `/song/${NEW_B}`);
    try {
      const snap = collectSunoRenderSnapshot({ songId: NEW_B });
      expect(snap.clocks).toEqual(['0:00']);
      expect(sunoRenderPhase(snap)).toBe('pending');
    } finally {
      restore();
    }
  });
  // Uniquely catches a lone related row growing over this song's own player when the page has no link to this song.
  it('keeps this song\'s player clock when a lone related row shares its container', () => {
    const body = h('div', {}, [
      h('div', {}, [
        h('div', {}, [h('span', {}, '0:00'), h('span', {}, ' / '), h('span', {}, '3:21')]),
        h('div', {}, [h('a', { href: `/song/${NEW_A}` }, [h('span', {}, 'Related take')]), h('span', {}, '2:00')]),
      ]),
    ]);
    const restore = installDom(body, `/song/${NEW_B}`);
    try {
      const snap = collectSunoRenderSnapshot({ songId: NEW_B });
      expect(snap.clocks).toContain('3:21');
      expect(snap.clocks).not.toContain('2:00');
      expect(sunoRenderPhase(snap)).toBe('ready');
    } finally {
      restore();
    }
  });
});

describe('generateSunoSong WAV export', () => {
  const fields = { title: 'Example Song', style: 'synthwave', lyrics: 'example', instrumental: false };
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  it('waits while the song is still generating, then exports once', async () => {
    let polls = 0;
    const phases = [];
    const w = workflow({ render: () => {
      polls += 1;
      if (polls < 3) {
        phases.push('generating');
        expect(w.actions).not.toContain('export');
        return { onSongPage: false, hasSongLink: true, clocks: ['1:02'], busyLabels: ['42%'], status: 'streaming' };
      }
      phases.push('ready');
      return { onSongPage: false, hasSongLink: true, clocks: ['3:21'], busyLabels: [], status: '' };
    } });
    let time = 0;
    const steps = [];
    const out = await generateSunoSong(fields, {
      ...w, sleep: noSleep, now: () => (time += 1000), onProgress: (step) => steps.push(step),
    });
    expect(out.filename).toBe('music-example.wav');
    expect(phases).toEqual(['generating', 'generating', 'ready']);
    expect(w.actions.filter((action) => action === 'export')).toHaveLength(1);
    expect(steps).toEqual(['opening', 'generating', 'exporting', 'validating', 'importing']);
  });

  it('opens the song page when the workspace has no row yet, then exports the finished render', async () => {
    let polls = 0;
    const w = workflow({ render: () => {
      polls += 1;
      if (polls === 1) return { onSongPage: false, hasSongLink: false, clocks: [], busyLabels: [], status: '' };
      return { onSongPage: true, hasSongLink: true, clocks: ['3:21'], busyLabels: [], status: 'complete' };
    } });
    const out = await generateSunoSong(fields, { ...w, songIds: [NEW_B], sleep: noSleep });
    expect(out.songId).toBe(NEW_B);
    const songUrl = `https://suno.com/song/${NEW_B}`;
    expect(w.page.goto.mock.calls.map((call) => call[0]).filter((url) => url === songUrl)).toHaveLength(2);
    expect(w.actions.filter((action) => action === 'export')).toHaveLength(1);
  });

  it('fails a render that never finishes with a generation timeout and does not start the export', async () => {
    const w = workflow({ render: () => ({ onSongPage: false, hasSongLink: true, clocks: ['0:00'], busyLabels: ['Generating'], status: 'streaming' }) });
    let time = 0;
    const steps = [];
    const error = await generateSunoSong(fields, {
      ...w, songIds: [NEW_A], sleep: noSleep, now: () => (time += 60_000), generationTimeoutMs: 120_000,
      onProgress: (step) => steps.push(step),
    }).catch((err) => err);
    expect(error).toMatchObject({ code: 'SUNO_GENERATION_TIMEOUT', context: { stage: 'generating', reason: 'deadline-exceeded' } });
    expect(error.message).toBe('Suno: song generation deadline-exceeded');
    expect(steps).toEqual(['opening', 'generating']);
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(w.page.close).toHaveBeenCalled();
  });

  it('fails a render Suno marks failed without opening Download', async () => {
    const w = workflow({ render: () => ({ onSongPage: false, hasSongLink: true, clocks: [], busyLabels: [], status: 'error' }) });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A], sleep: noSleep }))
      .rejects.toMatchObject({ code: 'SUNO_GENERATION_FAILED', context: { stage: 'generating', reason: 'failed' } });
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('submits once, selects only WAV, saves the completed download, and imports the original file', async () => {
    const w = workflow();
    const onSubmitted = vi.fn();
    const out = await generateSunoSong(fields, { ...w, onSubmitted, sleep: noSleep });
    expect(out).toEqual({ songId: NEW_B, songIds: [NEW_A, NEW_B], filename: 'music-example.wav', sizeBytes: wav.length });
    expect(onSubmitted).toHaveBeenCalledWith([NEW_A, NEW_B]);
    expect(w.selected).toEqual(new Set(['WAV']));
    expect(w.actions.filter(x => x === 'export')).toHaveLength(1);
    expect(w.importAudio).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledWith('ffmpeg', expect.arrayContaining(['-protocol_whitelist', 'file', '-format_whitelist', 'wav', '-err_detect', 'explode']), expect.objectContaining({ timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, signal: expect.any(AbortSignal) }));
    expect(w.page.listenerCount('download')).toBe(0);
    expect(w.page.close).toHaveBeenCalled();
    expect(w.browser.close).toHaveBeenCalled();
    await expect(stat(w.savedPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('submits without exporting for the song checkpoint, then exports only the render the director picked', async () => {
    const w = workflow();
    const onSubmitted = vi.fn();
    expect(await submitSunoSongOnly(fields, { ...w, onSubmitted, sleep: noSleep })).toEqual([NEW_A, NEW_B]);
    expect(onSubmitted).toHaveBeenCalledWith([NEW_A, NEW_B]);
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(w.page.close).toHaveBeenCalled();

    const picked = workflow();
    const out = await generateSunoSong(fields, { ...picked, songIds: [NEW_A, NEW_B], exportSongId: NEW_A });
    expect(out).toMatchObject({ songId: NEW_A });
    expect(picked.page.goto).toHaveBeenCalledExactlyOnceWith(`https://suno.com/song/${NEW_A}`, expect.any(Object));
    expect(picked.actions.filter(x => x === 'export')).toHaveLength(1);
  });

  it('reports each sub-step in order, skips generating on a resume, and survives a throwing reporter', async () => {
    const steps = [];
    await generateSunoSong(fields, { ...workflow(), sleep: noSleep, onProgress: (step) => steps.push(step) });
    expect(steps).toEqual(['opening', 'generating', 'exporting', 'validating', 'importing']);

    const resumed = [];
    await generateSunoSong(fields, { ...workflow(), songIds: [NEW_A], onProgress: (step) => resumed.push(step) });
    expect(resumed).toEqual(['opening', 'exporting', 'validating', 'importing']);

    const out = await generateSunoSong(fields, { ...workflow(), songIds: [NEW_A], onProgress: () => { throw new Error('reporter broke'); } });
    expect(out.filename).toBe('music-example.wav');
  });

  it('imports a WAV the PortOS Browser saved to its download directory when Playwright emits no download event', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-suno-test-'));
    try {
      const w = workflow({ landsInDir: dir });
      const out = await generateSunoSong(fields, { ...w, songIds: [NEW_A] });
      expect(out).toMatchObject({ filename: 'music-example.wav' });
      expect(w.download.saveAs).not.toHaveBeenCalled();
      expect(w.actions.filter(x => x === 'export')).toHaveLength(1);
      expect(w.page.listenerCount('download')).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Uniquely catches the export opening the first "More options" on the page. Suno gives other
  // songs' cards that plain label and names the page song's own menu after its title.
  it("opens the page song's own menu when another song's menu comes first on the page", async () => {
    const songPage = songPageDocument([
      ['A', { href: `/song/${OLD}` }, 'Another Song'],
      ['BUTTON', { 'aria-label': 'More options', 'data-song': OLD }],
      ['H1', {}, 'Example Song'],
      ['BUTTON', { 'aria-label': 'More options for Example Song', 'data-song': NEW_A }],
      // The second take of the same request shares the title.
      ['A', { href: `/song/${NEW_B}` }, 'Example Song'],
      ['BUTTON', { 'aria-label': 'More options', 'data-song': NEW_B }],
    ]);
    const w = workflow({ songPage });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).resolves.toMatchObject({ songId: NEW_A });
    expect(w.page.waitForFunction).toHaveBeenCalledWith(markSunoSongMenu, expect.objectContaining({ songId: NEW_A }), expect.any(Object));
    expect(w.openedMenus).toEqual([[NEW_A]]);
    expect(w.imported).toEqual([NEW_A]);
  });

  // Uniquely catches "no menu could be tied to the song" falling back to whichever menu is there.
  it('opens nothing and fails when only other songs have a menu on the page', async () => {
    const songPage = songPageDocument([
      ['H1', {}, 'Example Song'],
      ['A', { href: `/song/${OLD}` }, 'Another Song'],
      ['BUTTON', { 'aria-label': 'More options', 'data-song': OLD }],
    ]);
    const w = workflow({ songPage });
    const error = await generateSunoSong(fields, { ...w, songIds: [NEW_A] }).catch((err) => err);
    expect(error).toMatchObject({ code: 'SUNO_AUDIO_DOWNLOAD_FAILED', context: { stage: 'find-song-menu', reason: 'song-menu-not-found' } });
    expect(w.openedMenus).toEqual([]);
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  // Uniquely catches a page that opens and only then moves to sign-in being reported as a missing menu.
  it('asks for a sign-in when the opened page moves to the sign-in page', async () => {
    const w = workflow({ songPage: songPageDocument([]), landsOn: 'https://accounts.suno.com/sign-in' });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ code: 'PUBLISH_LOGIN_REQUIRED' });
    expect(w.actions).toEqual([]);
  });

  // Uniquely catches a click that lands before the page listens for it stalling the export to its deadline.
  it('clicks the song menu again while it still reports closed, and gives up when it never opens', async () => {
    const w = workflow({ menuOpensOnClick: 2 });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).resolves.toMatchObject({ songId: NEW_A });
    expect(w.actions.filter((action) => action === 'menu')).toHaveLength(2);
    expect(w.actions.filter((action) => action === 'export')).toHaveLength(1);

    const stuck = workflow({ menuOpensOnClick: Infinity });
    await expect(generateSunoSong(fields, { ...stuck, songIds: [NEW_A] }))
      .rejects.toMatchObject({ code: 'SUNO_AUDIO_DOWNLOAD_FAILED', context: { stage: 'open-options', reason: 'song-menu-did-not-open' } });
    expect(stuck.actions).not.toContain('Download');
    expect(stuck.importAudio).not.toHaveBeenCalled();
  });

  // Uniquely catches pressing Download in another song's dialog, which spends one of the account's downloads.
  it('stops before the final Download click when the dialog names another song', async () => {
    const w = workflow({ dialogSong: 'other' });
    const error = await generateSunoSong(fields, { ...w, songIds: [NEW_A] }).catch((err) => err);
    expect(error).toMatchObject({ code: 'SUNO_AUDIO_WRONG_SONG', context: { stage: 'verify-dialog', reason: 'dialog-names-another-song' } });
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  // An unrelated download is neither an export result nor evidence of its failure cause.
  it('times out without blaming an unrelated download when the requested export never arrives', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-suno-test-'));
    vi.useFakeTimers();
    try {
      const w = workflow({ landsInDir: dir, stalled: 'event', alsoLands: [{ name: 'Unrelated.wav', bytes: exportOf(OLD) }] });
      const judged = vi.fn();
      const settled = generateSunoSong(fields, {
        ...w, songIds: [NEW_A], timeoutMs: 10_000,
        readAudioSongId: async (path) => { const id = await readAudioSongId(path); judged(id); return id; },
      }).catch((err) => err);
      // The folder never shows the requested song: the wait ends at the deadline.
      // The wait for the read stays well short of that deadline, so the two cannot race.
      await vi.waitFor(() => expect(judged).toHaveBeenCalledWith(OLD), { timeout: 5000 });
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await settled;
      expect(error).toMatchObject({ code: 'SUNO_AUDIO_TIMEOUT', context: { stage: 'wait-download', reason: 'deadline-exceeded' } });
      expect(await readFile(join(dir, 'Unrelated.wav'))).toEqual(exportOf(OLD));
      expect(w.importAudio).not.toHaveBeenCalled();
      expect(w.actions.filter((action) => action === 'export')).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Uniquely catches an unrelated download that lands during the export being imported in the song's place.
  it("leaves another song's download that lands first alone and imports the requested song's file", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'portos-suno-test-'));
    try {
      const w = workflow({ landsInDir: dir, alsoLands: [{ name: 'Another Song.wav', bytes: exportOf(OLD) }] });
      await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).resolves.toMatchObject({ songId: NEW_A });
      expect(w.imported).toEqual([NEW_A]);
      expect(await readFile(join(dir, 'Another Song.wav'))).toEqual(exportOf(OLD));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Uniquely catches a file that arrives as a browser download event skipping the identity gate.
  it.each([
    ["another song's id", { exportsSong: OLD }, 'SUNO_AUDIO_WRONG_SONG', 'song-id-mismatch'],
    ['no song id', { bytes: wav }, 'SUNO_AUDIO_UNVERIFIED', 'song-id-missing'],
  ])('never imports a completed download that names %s', async (_label, options, code, reason) => {
    const w = workflow(options);
    const error = await generateSunoSong(fields, { ...w, songIds: [NEW_A] }).catch((err) => err);
    expect(error).toMatchObject({ code, context: { stage: 'identify-audio', reason } });
    expect(JSON.stringify({ message: error.message, context: error.context })).not.toMatch(/song\.wav|portos-suno/);
    expect(w.importAudio).not.toHaveBeenCalled();
    await expect(stat(w.savedPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('never presses Create or imports when stopped while the form is opening', async () => {
    const w = workflow();
    const controller = new AbortController();
    w.page.goto.mockImplementationOnce(async () => controller.abort());
    const onSubmitted = vi.fn();
    await expect(generateSunoSong(fields, { ...w, signal: controller.signal, onSubmitted })).rejects.toThrow();
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(w.page.listenerCount('request')).toBe(0);
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('reopens an existing song for export without ever pressing Create', async () => {
    const w = workflow();
    const onSubmitted = vi.fn();
    const out = await generateSunoSong(fields, { ...w, songIds: [NEW_B], onSubmitted });
    expect(w.page.goto).toHaveBeenCalledExactlyOnceWith(`https://suno.com/song/${NEW_B}`, expect.any(Object));
    expect(w.page.fills).toEqual({});
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(out.songId).toBe(NEW_B);
  });

  it('hands the signed-in song page to onSongPage, and a failing page read never fails the export', async () => {
    const w = workflow();
    w.page.content = vi.fn(async () => '<html>song page</html>');
    const onSongPage = vi.fn();
    await generateSunoSong(fields, { ...w, songIds: [NEW_B], onSongPage });
    expect(onSongPage).toHaveBeenCalledWith('<html>song page</html>');

    const broken = workflow();
    broken.page.content = vi.fn(async () => { throw new Error('page gone'); });
    await expect(generateSunoSong(fields, { ...broken, songIds: [NEW_B], onSongPage: vi.fn() })).resolves.toMatchObject({ songId: NEW_B });
  });

  it.each(['event', 'save'])('bounds a stalled download %s and cleans up without importing or retrying the click', async (stalled) => {
    vi.useFakeTimers();
    const w = workflow({ stalled });
    const result = generateSunoSong(fields, { ...w, songIds: [NEW_A], timeoutMs: 1000 });
    const assertion = expect(result).rejects.toMatchObject({ code: 'SUNO_AUDIO_TIMEOUT', context: { reason: 'deadline-exceeded' } });
    await vi.waitFor(() => expect(w.actions).toContain('export'));
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(w.page.listenerCount('download')).toBe(0);
    expect(w.actions.filter(x => x === 'export')).toHaveLength(1);
    expect(w.page.close).toHaveBeenCalled();
    if (stalled === 'save') {
      expect(w.download.cancel).toHaveBeenCalled();
      await expect(stat(w.savedPath())).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it('allows generation readiness to take longer than the ordinary browser step timeout', async () => {
    vi.useFakeTimers();
    const w = workflow({ readyAfterMs: 90_000 });
    const result = generateSunoSong(fields, { ...w, songIds: [NEW_A] });
    await vi.waitFor(() => expect(w.actions).toContain('Download'));
    await vi.advanceTimersByTimeAsync(90_000);
    await expect(result).resolves.toMatchObject({ filename: 'music-example.wav' });
    expect(w.actions.filter(x => x === 'export')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a completed HTML response even when its body is song-sized', async () => {
    const w = workflow({ bytes: Buffer.from('<html>' + 'error'.repeat(30000)) });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ code: 'SUNO_AUDIO_INVALID' });
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    await expect(stat(w.savedPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects a successful decoder without positive audio frame evidence', async () => {
    const w = workflow();
    decode.mockResolvedValueOnce({ stdout: 'out_time_us=0\nprogress=end\n' });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ code: 'SUNO_AUDIO_INVALID' });
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('reports unavailable validation without importing when ffmpeg is absent', async () => {
    const w = workflow();
    findFfmpeg.mockResolvedValueOnce(null);
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ status: 503, code: 'SUNO_AUDIO_VALIDATION_UNAVAILABLE' });
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
  });

  it('cancels a pending save, removes listeners and staging files, and never imports', async () => {
    const w = workflow({ stalled: 'save' });
    const controller = new AbortController();
    const result = generateSunoSong(fields, { ...w, songIds: [NEW_A], signal: controller.signal });
    const assertion = expect(result).rejects.toMatchObject({ code: 'SUNO_AUDIO_CANCELLED' });
    await vi.waitFor(() => expect(w.download.saveAs).toHaveBeenCalled());
    controller.abort();
    await assertion;
    expect(w.download.cancel).toHaveBeenCalled();
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(w.page.listenerCount('download')).toBe(0);
    await expect(stat(w.savedPath())).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // Each fixture exercises export, confirmation, and import with a distinct
  // external selection contract, including semantic state without color classes.
  it.each(['aria-pressed', 'aria-checked', 'aria-selected', 'data-state', 'data-selected', 'legacy'])('exports only WAV using %s selection state', async (formatState) => {
    const w = workflow({ formatState });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).resolves.toMatchObject({ filename: 'music-example.wav' });
    expect(w.selected).toEqual(new Set(['WAV']));
    expect(w.importAudio).toHaveBeenCalledOnce();
  });

  it('stops a public WAV attempt before spending a download unlock', async () => {
    const w = workflow();
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A], allowUnlock: false })).rejects.toMatchObject({ code: 'SUNO_AUDIO_LOCKED' });
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('honors semantic false over stale selected-format colors', async () => {
    const w = workflow({ staleFormatClasses: true });
    await generateSunoSong(fields, { ...w, songIds: [NEW_A] });
    expect(w.selected).toEqual(new Set(['WAV']));
  });

  it('refuses unreadable restyled formats before toggling or downloading', async () => {
    const w = workflow({ formatState: 'unreadable' });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ context: { reason: 'format-selection-unreadable' } });
    expect(w.actions).toEqual(['menu', 'Download']);
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('fails closed before unlock when the format selection no longer works', async () => {
    const w = workflow({ ignoreSelection: true });
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ context: { reason: 'format-selection-failed' } });
    expect(w.actions).not.toContain('export');
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('rejects truncated audio even when its container metadata remains readable', async () => {
    const w = workflow();
    decode.mockRejectedValueOnce(new Error('private decoder output <user-home>/example.wav'));
    await expect(generateSunoSong(fields, { ...w, songIds: [NEW_A] })).rejects.toMatchObject({ code: 'SUNO_AUDIO_INVALID' });
    expect(w.importAudio).not.toHaveBeenCalled();
  });

  it('finishes a timed-out export even when both browser close calls stall', async () => {
    vi.useFakeTimers();
    const w = workflow({ stalled: 'event' });
    w.page.close.mockImplementation(() => new Promise(() => {}));
    w.browser.close.mockImplementation(() => new Promise(() => {}));
    const result = generateSunoSong(fields, { ...w, songIds: [NEW_A], timeoutMs: 1000 });
    const assertion = expect(result).rejects.toMatchObject({ code: 'SUNO_AUDIO_TIMEOUT' });
    await vi.waitFor(() => expect(w.actions).toContain('export'));
    await vi.advanceTimersByTimeAsync(2000);
    await assertion;
    expect(w.page.listenerCount('download')).toBe(0);
    expect(w.importAudio).not.toHaveBeenCalled();
    expect(w.actions.filter(x => x === 'export')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports fixed browser failure metadata without private download details', async () => {
    const w = workflow({ failure: 'failed https://example.com/?token=example-secret <user-home>/downloads' });
    const error = await generateSunoSong(fields, { ...w, songIds: [NEW_A] }).catch(err => err);
    expect(error).toMatchObject({ code: 'SUNO_AUDIO_DOWNLOAD_FAILED', context: { stage: 'check-download', reason: 'browser-download-failed' } });
    expect(JSON.stringify({ message: error.message, context: error.context })).not.toMatch(/example-secret|https:|user-home/);
    expect(w.importAudio).not.toHaveBeenCalled();
  });
});

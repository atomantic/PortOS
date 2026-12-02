// UI-driving voice tools: navigate, list interactables, read page text, and the
// DOM-mutating click/fill/select/check actions. `ui_navigate` is intentionally
// always-on (left out of TOOL_GROUPS) so "take me to X" works on any turn; the
// rest gate on UI_INTENT_RE. ui_click runs a destructive-action confirm gate.

import { normalizeLabel } from '../../../lib/navManifest.js';
import { resolveNavCommand } from '../../../lib/navSearchMetadata.js';
import {
  VOICE_THEME_FAMILIES,
  VOICE_THEME_MODES,
  VOICE_TRANSCEIVER_ACTIONS,
  parseChannelNumber,
  resolveThemeSelection,
} from '../../../lib/voiceUiCommands.js';
import { requiresConfirmation, buildPending } from '../confirmGate.js';
import { UI_KINDS, findUiElement } from './shared.js';

// Loose on purpose — false positives are cheap (one extra tool), false
// negatives are expensive (LLM guesses wrong or can't act).
export const UI_INTENT_RE = /\b(click|press|tap|hit|open|go to|take me|show me|show the|navigate|select|pick|switch|choose|change|tab|button|dropdown|field|input|fill|enter|type|write|check|uncheck|toggle|link|option|theme|dark|light|night|day(?:time)?|blueprint|kestrel|lumen|terminal|phosphor|drafting|transceiver|handset|overlay|widget|compact|minimi[sz](?:e|ing)|maximi[sz](?:e|ing)|expand(?:ing)?|collaps(?:e|ing)|hide|unhide|mute|unmute|channel|sidebar|command palette|on (?:this|the) page|what(?:'s)? (?:on|here|does (?:this|the page))|read (?:this|the page|me (?:this|the page|what))|read (?:it )?(?:aloud|out))\b/i;
// Strong form-fill signal: when the user is clearly directing content INTO
// a specific field, brain_capture/daily_log_append must be suppressed even
// if capture verbs appear inside the value (e.g. "fill description with
// 'remember to buy milk'"). Matches a UI-fill verb within ~60 chars of a
// form-field word in either order — "fill the description with X", "type X
// in the body", "set the title to X", "put Y in description".
export const UI_FILL_INTENT_RE = /\b(?:fill|type|enter|put|write|set)\b[^.!?\n]{0,60}?\b(?:description|name|title|subject|body|content|field|input|textarea|form|label|placeholder|caption)\b/i;

export const UI_TOOLS = [
  {
    name: 'ui_navigate',
    description:
      'Navigate the UI to a page. Use for "take me to X" / "open X" / "go to X" — including the Daily Log when the user just wants to VIEW it without writing. ' +
      'For a named Music Video Studio project, pass its title as `musicVideoProject`. This opens the editing workspace directly. Pass page="music video projects" for the project library. ' +
      'Pass `page` as a short name the user would say: tasks, agents, gsd, briefing, calendar, goals, brain, meatspace, memory, messages, settings, shell, instances, wiki, character, health, body, alcohol, daily log, journal, etc. ' +
      'Server resolves fuzzy — "chief of staff tasks", "cos tasks", "task page" all map to tasks. If no match, the error lists valid names. ' +
      'Only prefer daily_log_open over this tool when the user clearly wants to write/dictate ("start", "new", "entry", "make", "dictate"); plain "open my daily log" or "go to the daily log" should use ui_navigate.',
    parameters: {
      type: 'object',
      properties: {
        page: {
          type: 'string',
          description: 'Short page name the user said (e.g. "tasks", "calendar"). Server fuzzy-matches.',
        },
        musicVideoProject: {
          type: 'string',
          description: 'Title of the Music Video Studio project to open, as spoken by the user.',
        },
        path: {
          type: 'string',
          description: 'Explicit route path starting with / (e.g. "/cos/tasks"). Only when page doesn\'t fit.',
        },
      },
    },
    execute: async ({ page, path, musicVideoProject } = {}, ctx = {}) => {
      if (typeof musicVideoProject === 'string') {
        const title = normalizeLabel(musicVideoProject);
        const { listProjectNames } = await import('../../musicVideo/projects.js');
        const matches = title ? (await listProjectNames()).filter(({ name }) => normalizeLabel(name) === title) : [];
        if (matches.length !== 1) {
          return matches.length > 1
            ? { ok: false, summary: 'Several Music Video projects have that title. Open Music Video projects to choose one.' }
            : { ok: false, summary: 'No Music Video project matches that title.' };
        }
        const [project] = matches;
        const projectPath = `/music-video/${encodeURIComponent(project.id)}`;
        ctx.sideEffects?.push({ type: 'navigate', path: projectPath });
        return { ok: true, path: projectPath, summary: `Opened ${project.name}.` };
      }

      let target = null;
      let resolvedKey = null;

      const currentPath = ctx.state?.ui?.path || '';
      const mvMatch = currentPath.match(/^\/music-video\/([^/?#]+)/);
      const openProjectId = mvMatch && mvMatch[1] !== 'new' ? mvMatch[1] : null;

      if (openProjectId && page && typeof page === 'string') {
        const norm = page.trim().toLowerCase().replace(/\s+/g, '-').replace(/[.!?:;,"']+$/, '');
        const MV_STAGES = {
          setup: 'setup',
          'cast-and-sets': 'cast-sets',
          'cast-sets': 'cast-sets',
          board: 'board',
          'the-board': 'board',
          'open-the-board': 'board',
          plan: 'board',
          'the-plan': 'board',
          previz: 'previz',
          previs: 'previz',
          'greybox-previz': 'previz',
          'scene-board': 'produce',
          shots: 'produce',
          'the-shots': 'produce',
          produce: 'produce',
          compose: 'compose',
          review: 'review',
          publish: 'publish',
        };
        const stage = MV_STAGES[norm] || (norm.startsWith('open-') ? MV_STAGES[norm.replace(/^open-/, '')] : null);
        if (stage) {
          target = `/music-video/${openProjectId}/${stage}`;
          resolvedKey = stage;
        }
      }

      if (!target && page && typeof page === 'string') {
        const hit = resolveNavCommand(page);
        if (hit) {
          target = hit.path;
          resolvedKey = hit.matched;
          if (openProjectId && target.startsWith('/music-video/') && !target.includes('?')) {
            const stage = target.replace(/^\/music-video\//, '').split('/')[0];
            target = `/music-video/${openProjectId}/${stage}`;
          }
        }
      }
      // A model-chosen raw path must stay in-app: `//host` and `/\\host` are
      // protocol-relative and the client would leave the origin.
      if (!target && typeof path === 'string' && /^\/(?![/\\])/.test(path)) target = path;
      if (!target) {
        const suggestions = ['tasks', 'agents', 'gsd', 'briefing', 'calendar', 'goals', 'brain', 'meatspace', 'messages', 'settings', 'shell', 'instances'];
        return {
          ok: false,
          error: `Unknown page "${page || path || ''}"`,
          suggestions,
          summary: `I don't know that page. Try: ${suggestions.slice(0, 6).join(', ')}.`,
        };
      }
      ctx.sideEffects?.push({ type: 'navigate', path: target });
      return { ok: true, path: target, summary: `Opened ${resolvedKey || target}.` };
    },
  },

  {
    name: 'ui_list_interactables',
    description: 'List interactive elements on the current page. Fallback when the per-turn UI summary isn\'t enough.',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: UI_KINDS, description: 'Optional kind filter.' },
      },
    },
    execute: async ({ kind } = {}, ctx = {}) => {
      const ui = ctx.state?.ui;
      if (!ui || !Array.isArray(ui.elements)) {
        return { ok: false, error: 'No UI index available. The user may not have the voice widget loaded.' };
      }
      const items = kind ? ui.elements.filter((e) => e.kind === kind) : ui.elements;
      return {
        ok: true,
        path: ui.path,
        title: ui.title,
        count: items.length,
        items: items.slice(0, 100),
        summary: `${items.length} interactive element${items.length === 1 ? '' : 's'} on ${ui.title || ui.path || 'this page'}.`,
      };
    },
  },

  {
    name: 'ui_read',
    description:
      'Read back the visible text on the current page. Use when the user asks "what does this say?", "read this aloud", "what\'s on the page?", "read me the page". ' +
      'Returns the user-visible textual content of the main content area (excluding nav rails, asides, and the voice widget itself). ' +
      'Output is capped at ~8 KB; longer pages are tail-trimmed on a word boundary with an ellipsis. ' +
      'Default behavior (summarize=false): read the returned `content` verbatim — do NOT summarize. ' +
      'When the user asks for a summary instead ("what is this page about?", "summarize this page"), pass summarize=true and produce a short summary of `content` rather than reading it verbatim.',
    parameters: {
      type: 'object',
      properties: {
        summarize: {
          type: 'boolean',
          description: 'If true, the LLM may summarize before reading aloud (use when the user asks "what is this page about?" rather than "read this to me"). Default false — speak `content` verbatim.',
        },
      },
    },
    execute: async ({ summarize = false } = {}, ctx = {}) => {
      const ui = ctx?.state?.ui;
      // The client no longer ships the visible-text blob with every index —
      // it sets `textOnDemand` and we fetch it lazily here, only when ui_read
      // actually runs. Resolution order:
      //   1. Eager/legacy text already on the snapshot (older client, or a
      //      prior ui_read in this turn cached it) → use it directly.
      //   2. textOnDemand client → request it now via ctx.requestUiText().
      //   3. Neither (very old / no widget) → "no text available".
      let text = typeof ui?.text === 'string' && ui.text.trim() ? ui.text : null;
      if (!text && ui?.textOnDemand && typeof ctx?.requestUiText === 'function') {
        const fetched = await ctx.requestUiText();
        if (typeof fetched === 'string' && fetched.trim()) text = fetched;
      }
      if (!text) {
        return {
          ok: false,
          error: 'No page text available',
          summary: "I can't see the page content right now — make sure the voice widget is loaded and try again.",
        };
      }
      return {
        ok: true,
        path: ui?.path,
        title: ui?.title,
        content: text,
        chars: text.length,
        summarize: !!summarize,
        // Keep `summary` short so the LLM message history isn't doubled — the
        // full body lives in `content`.
        summary: `Read page "${ui?.title || ui?.path || 'current page'}" (${text.length} chars).`,
      };
    },
  },

  {
    name: 'ui_click',
    description: 'Click a tab, button, or link on the current page by visible label. "Select Memory tab" → label="Memory", kind="tab".',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Visible label.' },
        kind: { type: 'string', enum: ['tab', 'button', 'link'], description: 'Optional kind hint.' },
      },
      required: ['label'],
    },
    execute: async ({ label, kind } = {}, ctx = {}) => {
      const hit = findUiElement(ctx, label, kind);
      if (!hit.entry) return hit.err;
      // Destructive-action confirmation gate. If the resolved label looks
      // destructive (delete/remove/discard/reset/clear) OR the control was
      // annotated `data-voice-guard="confirm"` (an outbound effect the label
      // alone doesn't name), stash a pending record on the per-session state
      // and ask the LLM to prompt the user for spoken confirmation. The next
      // user turn is intercepted by pipeline.js → resolvePending() which
      // either re-issues the click or cancels. Skip if the caller already
      // confirmed (re-issue path).
      if (ctx.state && !ctx.confirmed && requiresConfirmation(hit.entry)) {
        ctx.state.pendingDestructive = buildPending({
          tool: 'ui_click',
          args: { label: hit.entry.label, kind: hit.entry.kind },
          target: { ref: hit.entry.ref, label: hit.entry.label, kind: hit.entry.kind },
        });
        return {
          ok: true,
          confirmation_required: true,
          label: hit.entry.label,
          kind: hit.entry.kind,
          summary: `That looks destructive — confirm by saying "yes" or "confirm" to ${hit.entry.label}, or "cancel" to skip.`,
        };
      }
      ctx.sideEffects?.push({ type: 'ui:click', target: { ref: hit.entry.ref, label: hit.entry.label } });
      return { ok: true, label: hit.entry.label, kind: hit.entry.kind, summary: `Clicked ${hit.entry.label}.` };
    },
  },

  {
    name: 'ui_fill',
    description: 'Type text into an input or textarea by its label. Use ui_select for dropdowns, ui_check for checkboxes.',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Visible label of the input.' },
        value: { type: 'string', description: 'Text to fill in.' },
      },
      required: ['label', 'value'],
    },
    execute: async ({ label, value } = {}, ctx = {}) => {
      const hit = findUiElement(ctx, label, ['input', 'textarea']);
      if (!hit.entry) return hit.err;
      // Filling gates ONLY on an explicit `data-voice-guard="confirm"`
      // annotation, never on the destructive-label heuristic: text entry is
      // reversible and the client already scrolls the field into view, so a
      // blanket fill gate would just be noise. An unmarked field behaves
      // exactly as before this change.
      const filledValue = String(value ?? '');
      if (ctx.state && !ctx.confirmed && hit.entry.guard === 'confirm') {
        ctx.state.pendingDestructive = buildPending({
          tool: 'ui_fill',
          args: { label: hit.entry.label, value: filledValue },
          target: { ref: hit.entry.ref, label: hit.entry.label, kind: hit.entry.kind },
        });
        return {
          ok: true,
          confirmation_required: true,
          label: hit.entry.label,
          summary: `That field needs confirmation before I fill it — confirm by saying "yes" or "confirm" to fill ${hit.entry.label}, or "cancel" to skip.`,
        };
      }
      ctx.sideEffects?.push({ type: 'ui:fill', target: { ref: hit.entry.ref, label: hit.entry.label }, value: filledValue });
      return { ok: true, label: hit.entry.label, summary: `Filled ${hit.entry.label}.` };
    },
  },

  {
    name: 'ui_select',
    description: 'Pick an option from a <select> dropdown by label. "Set status to Active" → label="Status", option="Active".',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Visible label of the select.' },
        option: { type: 'string', description: 'Option text or value.' },
      },
      required: ['label', 'option'],
    },
    execute: async ({ label, option } = {}, ctx = {}) => {
      const hit = findUiElement(ctx, label, 'select');
      if (!hit.entry) return hit.err;
      ctx.sideEffects?.push({ type: 'ui:select', target: { ref: hit.entry.ref, label: hit.entry.label }, option: String(option) });
      return { ok: true, label: hit.entry.label, option, summary: `Selected ${option} on ${hit.entry.label}.` };
    },
  },

  {
    name: 'ui_check',
    description: 'Toggle a checkbox or radio by label. checked=true to check, false to uncheck.',
    parameters: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Visible label.' },
        checked: { type: 'boolean', description: 'Desired state.' },
      },
      required: ['label', 'checked'],
    },
    execute: async ({ label, checked } = {}, ctx = {}) => {
      const hit = findUiElement(ctx, label, ['checkbox', 'radio']);
      if (!hit.entry) return hit.err;
      const wantChecked = !!checked;
      // Same gate as ui_click: destructive label OR an explicit
      // `data-voice-guard="confirm"` annotation.
      if (ctx.state && !ctx.confirmed && requiresConfirmation(hit.entry)) {
        ctx.state.pendingDestructive = buildPending({
          tool: 'ui_check',
          args: { label: hit.entry.label, checked: wantChecked },
          target: { ref: hit.entry.ref, label: hit.entry.label, kind: hit.entry.kind },
        });
        return {
          ok: true,
          confirmation_required: true,
          label: hit.entry.label,
          checked: wantChecked,
          summary: `That looks destructive — confirm by saying "yes" or "confirm" to ${wantChecked ? 'check' : 'uncheck'} ${hit.entry.label}, or "cancel" to skip.`,
        };
      }
      ctx.sideEffects?.push({ type: 'ui:check', target: { ref: hit.entry.ref, label: hit.entry.label }, checked: wantChecked });
      return { ok: true, label: hit.entry.label, checked: wantChecked, summary: `${checked ? 'Checked' : 'Unchecked'} ${hit.entry.label}.` };
    },
  },

  {
    name: 'ui_set_theme',
    description:
      'Change the PortOS interface theme or day/night mode (the bottom navigation theme tools). ' +
      'Supports mode-only requests that keep the current theme family ("change the theme to night", "day mode", "light mode", "dark mode", "toggle dark mode"), ' +
      'family + mode combinations ("blueprint day", "kestrel night", "terminal day"), and named themes ' +
      '(Classic Midnight, Classic Noon, Lumen Glass, Lumen Glass Day, Black ICE Terminal, Phosphor Paper, Blueprint Ops, Drafting Paper, Kestrel Neon, Kestrel Dawn).',
    parameters: {
      type: 'object',
      properties: {
        theme: {
          type: 'string',
          description: 'Spoken theme name or mode, e.g. "night", "day", "blueprint day", "drafting paper", "kestrel neon", "toggle".',
        },
        family: {
          type: 'string',
          enum: [...VOICE_THEME_FAMILIES],
          description: 'Optional theme family. Omit to keep the current theme family.',
        },
        mode: {
          type: 'string',
          enum: [...VOICE_THEME_MODES, 'toggle'],
          description: 'Optional day (light) or night (dark) variant, or "toggle" to flip. Omit to keep the current mode when switching family.',
        },
      },
    },
    execute: async ({ theme, family, mode } = {}, ctx = {}) => {
      const { getSettings } = await import('../../settings.js');
      const currentThemeId = (await getSettings().catch(() => null))?.theme;
      const resolved = resolveThemeSelection({ theme, family, mode, currentThemeId });
      if (!resolved) {
        return {
          ok: false,
          error: `Unknown theme "${theme || family || mode || ''}"`,
          summary: 'I did not recognize that theme. Try day, night, Classic, Glass, Terminal, Blueprint, or Kestrel.',
        };
      }
      ctx.sideEffects?.push({ type: 'theme', ...resolved.spec });
      return {
        ok: true,
        themeId: resolved.id,
        label: resolved.label,
        family: resolved.family,
        mode: resolved.mode,
        summary: `Switched theme to ${resolved.label}.`,
      };
    },
  },

  {
    name: 'ui_transceiver',
    description:
      'Control the PortOS voice transceiver overlay and shell chrome. ' +
      'Use action="minimize" to collapse the transceiver to the compact bar, action="show" to show/expand the full transceiver overlay, ' +
      'action="hide" to hide the voice widget, action="mute"/"unmute" to mute or unmute voice audio, ' +
      'action="channel" (with `channel` 1–6 or a channel/agent name like "Alba") to switch the active transceiver channel, ' +
      'action="command_palette" to open the bottom-nav search/command palette, or action="sidebar_collapse"/"sidebar_expand"/"sidebar_toggle" to control the navigation sidebar.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...VOICE_TRANSCEIVER_ACTIONS],
          description: 'Transceiver or shell action to perform.',
        },
        channel: {
          type: 'string',
          description: 'For action="channel": 1-based channel number ("1"–"6") or channel/agent name (e.g. "Alba").',
        },
      },
      required: ['action'],
    },
    execute: async ({ action, channel } = {}, ctx = {}) => {
      if (!VOICE_TRANSCEIVER_ACTIONS.includes(action)) {
        return { ok: false, error: `Unknown transceiver action "${action || ''}"`, summary: 'I cannot do that transceiver action.' };
      }

      if ((action === 'minimize' || action === 'hide') && /^\/voice\/call\/?(?:\?|$)/i.test(ctx.state?.ui?.path ?? '')) {
        return {
          ok: false,
          summary: 'Minimize and hide only apply to the floating voice widget.',
        };
      }

      if (action === 'channel') {
        const { getAvatarLibrary, updateAvatarChannels } = await import('../avatarLibrary.js');
        const library = await getAvatarLibrary();
        const channels = Array.isArray(library?.channels) ? library.channels : [];
        let matchedIndex = -1;
        const parsedNumber = parseChannelNumber(channel);
        if (parsedNumber && parsedNumber <= channels.length) {
          matchedIndex = parsedNumber - 1;
        } else if (typeof channel === 'string' && channel.trim()) {
          const needle = channel.trim().toLowerCase();
          matchedIndex = channels.findIndex((ch) =>
            (typeof ch?.agent?.name === 'string' && ch.agent.name.trim().toLowerCase() === needle)
            || (typeof ch?.label === 'string' && ch.label.trim().toLowerCase() === needle),
          );
          if (matchedIndex === -1) {
            matchedIndex = channels.findIndex((ch) =>
              (typeof ch?.agent?.name === 'string' && ch.agent.name.trim().toLowerCase().includes(needle))
              || (typeof ch?.label === 'string' && ch.label.trim().toLowerCase().includes(needle)),
            );
          }
        }
        if (matchedIndex < 0 || matchedIndex >= channels.length) {
          return {
            ok: false,
            error: `Unknown channel "${channel || ''}"`,
            summary: 'I could not find that channel. Pick channel 1 through 6 or a channel name.',
          };
        }
        await updateAvatarChannels({ active: matchedIndex });
        const target = channels[matchedIndex];
        const displayName = target?.agent?.name || target?.label || '';
        return {
          ok: true,
          action: 'channel',
          channel: matchedIndex + 1,
          label: displayName,
          summary: `Switched to channel ${matchedIndex + 1}${displayName ? `, ${displayName}` : ''}.`,
        };
      }

      ctx.sideEffects?.push({ type: 'transceiver', action });
      const summaries = {
        minimize: 'Minimized the transceiver.',
        show: 'Showing the transceiver overlay.',
        hide: 'Hid the transceiver.',
        mute: 'Muted voice output.',
        unmute: 'Unmuted voice output.',
        command_palette: 'Opened the command palette.',
        sidebar_collapse: 'Collapsed the sidebar.',
        sidebar_expand: 'Expanded the sidebar.',
        sidebar_toggle: 'Toggled the sidebar.',
      };
      return { ok: true, action, summary: summaries[action] };
    },
  },
];

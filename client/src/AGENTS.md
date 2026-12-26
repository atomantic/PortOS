# Client conventions (`client/src/`)

Root instructions apply, including owned routing and icon modules.

Navigation: [services](services/README.md) and [hooks](hooks/README.md) list the naming rules and core primitives.

## UI conventions

- Style actions with the shared `.port-btn` vocabulary (`.port-btn-primary`, `.port-btn-secondary`, `.port-btn-tint`, `.port-btn-danger`) instead of hand-coding `bg-port-accent text-white`; one primary action per view. Use text links for navigation and references.
- **Replace off-token Tailwind palette colors in touched files.** Prefer semantic `port-*` tokens (`text-port-text`, `text-port-text-muted`, `bg-port-card`, `border-port-border`, `text-port-on-accent`) over raw `text-white`/`text-gray-*`/`bg-slate-*` utilities as `styles/legacyThemeAliases.css` is phased out.
- Name missing prerequisites beside the blocked action, link the exact setup or record and offer retry.
- Display timestamps in browser-local time with `lib/formatters.js`. Use ISO for transport and persistence. Preserve schedule timezones and date-keyed reporting.
- Apply the [workspace design guide](../../docs/UX_DESIGN_GUIDE.md) incrementally on new or redesigned admin pages. Scope CSS and behavior changes to the requested page.
- Use inline confirmations and toasts in place of browser dialogs.
- Pair form labels and input IDs.
- Follow the [narrow-container contract](../../docs/UX_DESIGN_GUIDE.md#narrow-monitors-and-embedded-containers). Verify that child rectangles and scroll dimensions show grids reflow without horizontal overflow.
- Let caller display classes override shared `inline-flex` defaults. Follow `Pill`'s `OWN_DISPLAY`.
- Cap popovers of 256px or wider with `max-w-[calc(100vw-1rem)]`.
- Keep hover-revealed actions visible on touch.
- Give icon-only buttons a 44px hit area, using coarse-pointer variants in dense rows.
- Set `touch-none` on drag handles. Use long-press when the drag source must keep native panning.
- Size fields to their content, share rows where they fit and stack in narrow containers.
- Use `TabPills` for sub-nav (scrollable labeled strip with edge fades and conditional chevrons on phones).
- Keep actionable content visible without scrolling.
- Build host URLs from `window.location.hostname` for Tailscale. Never hardcode localhost.
- Use `.port-media-overlay` variants for chrome over media in both themes.
- Alphabetize unpinned sidebar groups and links. Keep page tabs visible and pinnable.
- Claim Space with `useKeyCapture` and centralize global-key guards in `shouldIgnoreGlobalKey`. Spread `noPointerFocusSurfaceProps` on key-owning surfaces, or `passPointerFocusProps` on a workspace with text fields.
- **Never `autoFocus` a control revealed by key-submit.** Keep focus on the submitting control and ignore repeated Enter events.
- A one-line field that saves on blur takes `onKeyDown={commitOnEnter}`, or `commitOnEnterToGroup` where Space plays. A bare `blur()` drops keyboard focus to the page.
- Use `lib/safeStorage.js` for Web Storage.
- **Push, don't poll.** Fetch once, update from events and apply mutation responses immediately. Follow the [realtime and polling contract](../../docs/UX_DESIGN_GUIDE.md#realtime-updates-not-polling).
- Use `useAutoRefetch` with `enabled` for sanctioned polling. Use `immediate: false` if another effect owns the first fetch. Document local-only timers.
- Keep timer and `fetch` names free of local bindings.
- Discard stale async effect responses on identity change.
- Use `formatCount` / `formatUsd`. Pass `{ fallback: '0' }` only where an absent count means zero.
- Preserve reading position on [list deletion](../../docs/UX_DESIGN_GUIDE.md#list-deletion-and-reading-position).

## API errors and save gating

- `request()` in `services/apiCore.js` toasts by default. Callers that own or intentionally suppress error UI pass `{ silent: true }`. Give new API wrappers an `options` parameter.
- Gate server actions on saved settings. Disable dependent actions while settings are dirty or saving.

## Routing and deep linking

- **Tabbed pages use URL params** (`/devtools/history`), not tab state.
- **Deep-link selectable records through route params.** Navigate to the index after clear or delete and render a fallback for stale IDs.
- Set scroll mode by route placement in `App.jsx`. Never derive it from the pathname. Put `PageLayout` under `<FullWidthMain />` and document/form routes under `<PaddedMain />`.
- **Moving a page needs no hand-written redirect**: add the old path to its `NAV_COMMANDS` `previousPaths`.

Follow [portos-add-page](../../.agents/skills/portos-add-page/SKILL.md) for new pages.

## Drawers and collections

- Use `Drawer.jsx` and follow the [drawer contract](../../docs/UX_DESIGN_GUIDE.md#config-drawers).
- Use bounded server pages and query-wide search and counts for [growing lists](../../docs/UX_DESIGN_GUIDE.md#large-collections-and-incremental-loading).

## Socket-driven UI

Use `useSocketResource` for reads and `useSocketEvent` for payloads. Use its subscription helpers from effects and shared stores. Declare missing server events in `server/lib/socketContracts/`. Follow [portos-socket-ui](../../.agents/skills/portos-socket-ui/SKILL.md) for socket views and stale-response handling.

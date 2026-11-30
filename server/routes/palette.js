/**
 * Command Palette Routes
 *
 *   GET  /api/palette/manifest        → { nav, actions }
 *   POST /api/palette/action/:id      → dispatches a palette-safe voice tool
 *
 * Navigation + actions share their source with the voice agent (navManifest +
 * voice/tools.js). Adding a palette action: whitelist its id below with a
 * label + section; description/parameters hydrate from the voice tool
 * registry automatically.
 */

import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { NAV_COMMANDS_WITH_SEARCH } from '../lib/navSearchMetadata.js';
import { actionBodySchema, manifestQuerySchema } from '../lib/paletteValidation.js';
import { dispatchTool, getToolMetadata } from '../services/voice/tools.js';

const router = Router();

// Palette-safe subset of voice tools. Excluded: DOM-driving ui_* tools
// (ui_click/ui_fill/ui_navigate need a live voice DOM context), dictation
// toggles (voice-widget state), daily_log_open (pushes a sideEffect HTTP
// callers can't consume), and ui_describe_visually (needs the live voice
// widget's screenshot round-trip — the palette has no screen-capture path).
// ui_ask is the explicit exception — it has no DOM dependency and runs the
// same askService pipeline a non-voice caller wants.
// pm2_restart is flagged destructive so the client can confirm.
const PALETTE_ACTIONS = [
  { id: 'brain_capture',           label: 'Capture to Brain',        section: 'Brain' },
  { id: 'brain_search',            label: 'Search Brain',            section: 'Brain' },
  { id: 'brain_list_recent',       label: 'Recent Brain entries',    section: 'Brain' },
  { id: 'goal_list',               label: 'List goals',              section: 'Goals' },
  { id: 'goal_update_progress',    label: 'Update goal progress',    section: 'Goals' },
  { id: 'goal_log_note',           label: 'Log note on goal',        section: 'Goals' },
  { id: 'meatspace_log_drink',     label: 'Log a drink',             section: 'Health' },
  { id: 'meatspace_log_nicotine',  label: 'Log nicotine',            section: 'Health' },
  { id: 'meatspace_log_weight',    label: 'Log weight',              section: 'Health' },
  { id: 'meatspace_log_workout',   label: 'Log a workout',           section: 'Health' },
  { id: 'meatspace_summary_today', label: "Today's health summary",  section: 'Health' },
  { id: 'calendar_today',          label: "Today's calendar",        section: 'Calendar' },
  { id: 'calendar_next',           label: 'Next calendar event',     section: 'Calendar' },
  { id: 'weather_now',             label: 'Current weather',         section: 'System' },
  { id: 'timer_set',               label: 'Set a timer',             section: 'System' },
  { id: 'feeds_digest',            label: 'Feed digest',             section: 'Feeds' },
  { id: 'pm2_status',              label: 'PM2 status',              section: 'System' },
  { id: 'pm2_restart',             label: 'Restart a PM2 process',   section: 'System', destructive: true },
  { id: 'daily_log_read',          label: "Read today's log",        section: 'Brain' },
  { id: 'daily_log_append',        label: 'Append to daily log',     section: 'Brain' },
  { id: 'ui_ask',                  label: 'Ask Yourself',            section: 'Ask' },
  { id: 'image_generate',          label: 'Generate Image',          section: 'Create' },
  { id: 'dispatch_code_agent',     label: 'Dispatch coding agent',   section: 'Agents' },
  { id: 'code_agent_status',       label: 'Coding agent status',     section: 'Agents' },
  { id: 'time_now',                label: 'Current time',            section: 'System' },
  { id: 'catalog_lookup',          label: 'Look up ingredient…',     section: 'Catalog' },
  { id: 'workspace_switch',        label: 'Switch workspace…',       section: 'Workspace' },
];

const PALETTE_ACTION_IDS = new Set(PALETTE_ACTIONS.map((a) => a.id));

// Computed once at module load — the nav manifest and voice tool registry
// are both module-scoped and do not change at runtime.
const MANIFEST = Object.freeze({
  nav: NAV_COMMANDS_WITH_SEARCH,
  actions: PALETTE_ACTIONS.map((a) => {
    const meta = getToolMetadata(a.id);
    return {
      ...a,
      description: meta?.description || '',
      parameters: meta?.parameters || { type: 'object', properties: {} },
    };
  }),
});

router.get('/manifest', asyncHandler(async (req, res) => {
  const { actionsOnly } = validateRequest(manifestQuerySchema, req.query ?? {});
  res.set('Cache-Control', 'private, max-age=300');
  if (actionsOnly === '1' || actionsOnly === 'true') {
    res.json({ actions: MANIFEST.actions });
    return;
  }
  res.json(MANIFEST);
}));

router.post('/action/:id', asyncHandler(async (req, res) => {
  const id = String(req.params.id || '');
  if (!PALETTE_ACTION_IDS.has(id)) {
    throw new ServerError(`Unknown palette action "${id}"`, { status: 404 });
  }
  const { args } = validateRequest(actionBodySchema, req.body ?? {});
  const result = await dispatchTool(id, args, { sideEffects: [], hasHostControl: () => true });
  if (result?.ok === false) {
    throw new ServerError(result.summary || result.error || 'Action failed', {
      status: result.status || (result.error && !result.summary ? 502 : 400),
      context: { result },
    });
  }
  res.json({ ok: true, result });
}));

export default router;

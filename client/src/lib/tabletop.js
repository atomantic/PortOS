// Re-export of the server tabletop (board game) leaves: component kinds, trims, render prompt, completion, and the rules engine, bots and simulator.
//
// One definition in `server/lib/tabletop/tabletopTemplates.js`, so the client never
// carries a second copy of the default sizes, the prompt composition or the
// curation counts.
export {
  TABLETOP_COMPONENT_KIND, TABLETOP_COMPONENT_KINDS, TABLETOP_COMPONENT_KIND_LABELS, TABLETOP_DEFAULT_SIZE_MM,
  TABLETOP_FORMAT, TABLETOP_FORMATS, TABLETOP_FORMAT_LABELS,
  TABLETOP_ITEM_STATUS, TABLETOP_ITEM_STATUSES, TABLETOP_LIMITS, TABLETOP_SIZE_MM_MAX, TABLETOP_SIZE_MM_MIN,
  composeTabletopRenderPrompt, isTabletopCardBack, tabletopAspectStyle, tabletopCardBackFor, tabletopCompletion,
  tabletopComponentInFlightJobId, tabletopComponentSizeMm, tabletopKindLabel, tabletopKindPluralLabel, tabletopRenderSize,
} from '../../../server/lib/tabletop/tabletopTemplates.js';
// The rules spec, engine, bots and simulator are pure leaves too: the Play and
// Simulate tabs run them in the browser on the same code the server tests.
export {
  TABLETOP_PASS_ACTION, TABLETOP_RULES_GRAMMAR, TABLETOP_RULES_LIMITS, checkTabletopRules, starterTabletopRules,
  tabletopRulesErrors,
} from '../../../server/lib/tabletop/tabletopRules.js';
export { tabletopPrintDescription } from '../../../server/lib/tabletop/tabletopPrint.js';
export { createTabletopEngine } from '../../../server/lib/tabletop/tabletopEngine.js';
export { TABLETOP_BOT, TABLETOP_BOTS, TABLETOP_BOT_LABELS, chooseTabletopMove, tabletopDecisionRandom } from '../../../server/lib/tabletop/tabletopBots.js';
export { TABLETOP_SIM_LIMITS, createTabletopSimulation } from '../../../server/lib/tabletop/tabletopSimulate.js';
export { seededRandom } from '../../../server/lib/seededRandom.js';

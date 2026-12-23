/**
 * Centralized user-facing UI copy glossary shared by server manifests and client views.
 *
 * Pure browser-safe leaf (zero imports) so both server modules (`navManifest.js`,
 * `decisionClassifiers.js`) and client shells (`navPresentation.js`, `SidebarNav.jsx`,
 * pages, widgets, and model controls) stay synchronized on canonical labels, short
 * descriptions, and icon pairings.
 */

export const WORKSPACES = Object.freeze({
  health: Object.freeze({
    id: 'meatspace',
    label: 'Health',
    subtitle: 'Personal Health Dashboard',
    bannerSection: 'Health data',
    ariaLabel: 'Health sections',
    icon: 'Heart',
    widgetTitle: 'Estimated Time Remaining',
  }),
  brainTraining: Object.freeze({
    id: 'post',
    label: 'Brain Training',
    subtitle: 'Daily Cognitive Drills',
    ariaLabel: 'Brain Training sections',
    icon: 'Zap',
    widgetTitle: 'Daily Brain Training',
  }),
  chiefOfStaff: Object.freeze({
    id: 'cos',
    label: 'Chief of Staff',
    subtitle: 'Autonomous Operations',
    icon: 'Crown',
  }),
});

export const TABS = Object.freeze({
  cosGsd: 'Projects',
  processesPm2: 'Background Processes',
});

export const PROCESS_COPY = Object.freeze({
  backgroundProcesses: 'Background Processes',
  processId: 'Process ID',
  parentProcess: 'Parent Process',
  emptyState: 'No background processes reporting.',
  memoryTooltip: 'Relative memory pressure across top background processes',
  devToolsBlurb: 'Background processes and running AI agents',
});

/**
 * How to set a server setting that has no control in PortOS. Follows the setting's name in a message.
 * Only this command reads `.env` again (docs/TROUBLESHOOTING.md, "Change a server setting").
 */
export const ENV_SETTING_STEPS = 'in the .env file in the PortOS folder, then run npm run pm2:restart there';

export const LOCAL_MODEL_ENGINES = Object.freeze({
  jev: Object.freeze({
    id: 'jev',
    name: 'Local Classifier',
    modelLabel: 'Accurate local decision model (4B)',
    icon: 'Scale',
    summary: 'Long or consequential decisions, with trained project heads.',
    purpose: 'Built-in decisions and longer inputs. Start here if it fits your machine.',
  }),
  'laya-mlx': Object.freeze({
    id: 'laya-mlx',
    name: 'Fast Local Model',
    modelLabel: 'Fast multilingual local model',
    icon: 'Gauge',
    summary: 'Measured beside the Local Classifier on every shipped decision; answers only a decision whose checked-in evaluation it passes (none today) and an explicit fast request to the decide call.',
    purpose: 'Fast manual tests and comparison on Apple Silicon. Not a replacement for the Local Classifier in built-in decisions.',
  }),
  'embedding-head': Object.freeze({
    id: 'embedding-head',
    name: 'Embedding head',
    modelLabel: 'A logistic head per decision over this install’s local embeddings model',
    icon: 'Sigma',
    summary: 'Answers a decision only once a head trained on this install’s own corpus for it beats the baselines and is adopted; tried first there.',
    purpose: 'Teach PortOS one recurring decision using examples and local embeddings.',
  }),
});

export const LOCAL_MODEL_HELP = Object.freeze({
  confidenceFormula: 'Each option gets a confidence score. The winner is the highest-scoring option, and the confidence gap is the difference between the top two options. The model only answers when that gap clears the minimum threshold; otherwise it abstains and falls back.',
  fastModelFormula: 'The Fast Local Model evaluates one question with a short choice per option. Its confidence gap is the difference between the top two choice scores, with a minimum threshold of at least 0.5. On the decisions below it is compared with the chat model and never answers in its place.',
  fastModelCaveat: 'Choice scores are relative rankings, not calibrated probabilities or Local Classifier scores. The minimum gap controls when the Fast Local Model abstains; it is not an accuracy guarantee.',
  floorSummary: 'Minimum confidence gap a decision must clear on that engine; per-option thresholds stay above it. Confidence ranges also compare shadow runs that fell under the threshold. A higher threshold is suggested from the lowest range where at least 95% of 50 or more comparisons agreed, and never below the default. Nothing changes a threshold on its own, and nothing lowers one.',
});

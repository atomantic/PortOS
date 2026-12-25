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
  processesPm2: 'Background Processes',
});

export const PROCESS_COPY = Object.freeze({
  backgroundProcesses: 'Background Processes (PM2)',
  processName: 'Background Process Name (PM2)',
  processNames: 'Background Process Names (PM2, comma-separated)',
  processNamesHelp: 'Names for PM2-managed processes. Leave blank to auto-generate from app name.',
  processId: 'Process ID',
  parentProcess: 'Parent Process',
  emptyState: 'No background processes reporting.',
  noProcessesFound: 'No background processes found',
  statusUnavailableTooltip: 'PM2 background process status could not be read — refresh to retry',
  memoryTooltip: 'Relative memory pressure across top background processes',
  devToolsBlurb: 'Background processes and running AI agents',
  saveBootList: 'Save startup list for reboot',
  saveBootListTooltip: 'Run pm2 save to save the currently running PM2 services for reboot',
  startsAtBootTooltip: 'This PM2 process is in the saved list replayed by pm2 resurrect at boot',
  whisperTranscriptionSubtitle: 'Background voice transcription service (PM2: portos-whisper)',
});

export const SPEECH_COPY = Object.freeze({
  ttsEngineLabel: 'Text-to-Speech engine',
  sttEngineLabel: 'Speech-to-Text engine',
  sttLanguageLabel: 'Speech-to-Text language',
  ttsRegistryEmpty: 'No Text-to-Speech engines were returned by this server.',
  ttsRegistryError: 'Could not load the Text-to-Speech engine registry. The saved engine remains selected.',
  whisperTitle: 'Whisper Speech-to-Text',
});

export const KNOWLEDGE_COPY = Object.freeze({
  wikiSubtitle: 'AI-maintained knowledge base',
});

export const CREATIVE_COPY = Object.freeze({
  startingImagePlaceholder: 'my-image.png (from your saved images library)',
  loraFolderLabel: 'data/loras/',
  visualDescriptorPlaceholder: 'consistent visual description (kept identical across shots)',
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
  compareConfidenceNote: 'Confidence is the Local Classifier’s entailment probability or the Fast Local Model’s uncalibrated choice probability; the two are not comparable. The Fast Local Model’s answer to a question nobody has evaluated is a weaker signal than the Local Classifier’s.',
  floorSummary: 'Minimum confidence gap a decision must clear on that engine; per-option thresholds stay above it. Confidence ranges also compare shadow runs that fell under the threshold. A higher threshold is suggested from the lowest range where at least 95% of 50 or more comparisons agreed, and never below the default. Nothing changes a threshold on its own, and nothing lowers one.',
});

/**
 * Single source of truth for banned internal jargon, retired codenames, and raw server paths
 * enforced by `scripts/check-ui-copy.js`. Each entry links a retired term to its canonical
 * replacement and matcher.
 */
export const BANNED_COPY_TERMS = Object.freeze({
  CoS: Object.freeze({
    term: 'CoS',
    replacement: WORKSPACES.chiefOfStaff.label,
    pattern: /\bCoS\b/,
    suggestion: `Use "${WORKSPACES.chiefOfStaff.label}" or "agent" instead of "CoS".`,
  }),
  'Agent Ops': Object.freeze({
    term: 'Agent Ops',
    replacement: WORKSPACES.chiefOfStaff.label,
    pattern: /\bAgent Ops\b/,
    suggestion: `No page has this name. Use "${WORKSPACES.chiefOfStaff.label}" or "agent" instead of "Agent Ops".`,
  }),
  TUI: Object.freeze({
    term: 'TUI',
    replacement: 'interactive session',
    pattern: /\bTUI\b/,
    suggestion: 'Use plain language (e.g. "interactive session" or "coding agent") instead of "TUI".',
  }),
  PM2: Object.freeze({
    term: 'PM2',
    replacement: PROCESS_COPY.backgroundProcesses,
    pattern: /\bPM2\b/,
    suggestion: `Use plain language (e.g. "${PROCESS_COPY.backgroundProcesses}", "background apps", or "managed services") for general copy; retain PM2 when it identifies the process manager in technical controls.`,
  }),
  cron: Object.freeze({
    term: 'cron',
    replacement: 'schedule',
    pattern: /\bcron\b/i,
    suggestion: 'Use plain language (e.g. "schedule" or "cadence") instead of "cron".',
  }),
  POST: Object.freeze({
    term: 'POST',
    replacement: WORKSPACES.brainTraining.label,
    pattern: /\bPOST\b(?!\s+\/)/,
    suggestion: `Use "${WORKSPACES.brainTraining.label}" instead of "POST" in user-facing copy.`,
  }),
  MeatSpace: Object.freeze({
    term: 'MeatSpace',
    replacement: WORKSPACES.health.label,
    pattern: /\bMeatSpace\b/i,
    suggestion: `Use "${WORKSPACES.health.label}" instead of "MeatSpace" in user-facing copy.`,
  }),
  Jev: Object.freeze({
    term: 'Jev',
    replacement: LOCAL_MODEL_ENGINES.jev.name,
    pattern: /\bJev\b/,
    suggestion: `Use "${LOCAL_MODEL_ENGINES.jev.name}" instead of "Jev" in user-facing copy.`,
  }),
  'Laya-MLX': Object.freeze({
    term: 'Laya-MLX',
    replacement: LOCAL_MODEL_ENGINES['laya-mlx'].name,
    pattern: /\bLaya-MLX\b/,
    suggestion: `Use "${LOCAL_MODEL_ENGINES['laya-mlx'].name}" instead of "Laya-MLX" in user-facing copy.`,
  }),
  LLM: Object.freeze({
    term: 'LLM',
    replacement: 'AI model',
    pattern: /\bLLM\b/,
    suggestion: 'Use plain language (e.g. "AI", "AI model", or "language model") instead of "LLM".',
  }),
  TTS: Object.freeze({
    term: 'TTS',
    replacement: 'Text-to-Speech',
    pattern: /(?<!-)\bTTS\b/,
    suggestion: 'Use "Text-to-Speech" or "voice" instead of "TTS".',
  }),
  STT: Object.freeze({
    term: 'STT',
    replacement: 'Speech-to-Text',
    pattern: /\bSTT\b/,
    suggestion: 'Use "Speech-to-Text" or "speech recognition" instead of "STT".',
  }),
  RawDataPath: Object.freeze({
    term: 'RawDataPath',
    replacement: 'plain-language folder description',
    pattern: /(?:^|[\s(`'"])\/?data\/[a-z0-9_.-]+(?:\/[a-z0-9_.*<>-]+)*/i,
    suggestion: 'Use a plain-language folder description unless the exact location is needed to complete an action.',
  }),
});

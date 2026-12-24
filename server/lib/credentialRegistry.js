// The registry of PortOS credentials — the single list Settings > Credentials renders.
//
// Pure catalog of PortOS credentials (`CREDENTIALS`, `CREDENTIAL_IDS`, `CREDENTIAL_TIERS`) — one entry
// per key/token an install can use (`id`, `label`, `unlocks`, `tier`, `getUrl`, `envVars`,
// `settingsPath`, `configurePath`, optional `feature`). Sits beside `instanceFeatureRegistry.js` so
// the two lists stay greppable together. Runtime resolution (settings / repo `.env` / inherited
// `process.env` / CLI / instance config) lives in `services/credentialInventory.js`. The Settings >
// Credentials page never receives a value or masked prefix.
//
// Pure data, no I/O, so a lib and a service can read it without a service→lib inversion. Runtime
// resolution — settings store, repo `.env`, inherited process.env, CLI/keychain, instance config —
// lives in `server/services/credentialInventory.js`.
//
// Ordered most-value-first. Adding a credential:
//   1. add a descriptor here;
//   2. point `configurePath` at the integration tab; `privateStore: true` enables
//      write-only management here for keys resolved through settings.js;
//   3. tag `feature` when an instance-feature id from instanceFeatureRegistry
//      stays dark without it;
//   4. set `readsEnvFile: true` only when the consumer reads the key from the
//      repo `.env` itself; PortOS does not load that file for anyone else;
//   5. set `keyFile` to the accepted extension (e.g. '.json') when the provider
//      hands out the key as a downloaded file, so the card offers a file picker.
// Presence and source only. Never the value, and not a masked prefix either.

export const CREDENTIAL_TIERS = Object.freeze(['free', 'metered', 'none']);

export const CREDENTIALS = Object.freeze([
  Object.freeze({
    id: 'huggingface',
    privateStore: true,
    label: 'Hugging Face',
    unlocks: 'Authenticated model, LoRA, and 3D-asset downloads (FLUX, LTX, Trellis, and gated Hub repos).',
    tier: 'free',
    getUrl: 'https://huggingface.co/settings/tokens',
    envVars: Object.freeze(['HF_TOKEN', 'HUGGINGFACE_HUB_TOKEN', 'HUGGINGFACEHUB_API_TOKEN', 'HUGGINGFACE_TOKEN']),
    settingsPath: 'imageGen.hfToken',
    configurePath: '/media/image?settings=1',
  }),
  Object.freeze({
    id: 'fal', label: 'fal.ai', privateStore: true,
    unlocks: 'Video and image generation through fal.ai.', tier: 'metered',
    getUrl: 'https://fal.ai/dashboard/keys', envVars: Object.freeze(['FAL_KEY']),
    settingsPath: 'videoGen.fal.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'reactor', label: 'reactor.inc', privateStore: true,
    unlocks: 'Video generation through reactor.inc.', tier: 'metered',
    getUrl: 'https://reactor.inc/', envVars: Object.freeze(['REACTOR_API_KEY']),
    settingsPath: 'videoGen.reactor.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'runway', label: 'Runway', privateStore: true,
    unlocks: 'Image and video generation through Runway\'s developer API.', tier: 'metered',
    getUrl: 'https://dev.runwayml.com/', envVars: Object.freeze(['RUNWAYML_API_SECRET']),
    settingsPath: 'videoGen.runway.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'higgsfield', label: 'Higgsfield', privateStore: true,
    unlocks: 'Image and video generation through Higgsfield\'s developer API. Paste KEY_ID:KEY_SECRET.', tier: 'metered',
    getUrl: 'https://console.higgsfield.ai', envVars: Object.freeze(['HIGGSFIELD_API_KEY']),
    settingsPath: 'videoGen.higgsfield.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'vivix', label: 'Vivix', privateStore: true,
    unlocks: 'Video generation (W1.2) through Vivix\'s developer API. W1.2 spends W credits, which are separate from A (avatar) credits.', tier: 'metered',
    getUrl: 'https://developers.vivix.ai/api-keys', envVars: Object.freeze(['VIVIX_API_KEY']),
    settingsPath: 'videoGen.vivix.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'google-cloud', label: 'Google Cloud (Agent Platform)', privateStore: true,
    unlocks: 'Image (Nano Banana, Imagen) and video (Veo) generation through Google Cloud Agent Platform. Paste an Agent Platform API key or a service account JSON key.', tier: 'metered',
    getUrl: 'https://console.cloud.google.com/agent-platform/api-keys', envVars: Object.freeze(['GOOGLE_CLOUD_API_KEY']),
    settingsPath: 'videoGen.google.apiKey', configurePath: '/settings/credentials', keyFile: '.json',
  }),
  Object.freeze({
    id: 'github',
    label: 'GitHub',
    unlocks: 'CoS agent PRs, `gh` on spawned CLIs, and the GitHub Dev Tools page.',
    tier: 'free',
    getUrl: 'https://github.com/settings/tokens',
    envVars: Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN']),
    settingsPath: null,
    configurePath: '/devtools/github',
  }),
  Object.freeze({
    id: 'anthropic',
    label: 'Anthropic / Claude',
    unlocks: 'Claude Code CLI/TUI coding agents and cloud Claude text.',
    tier: 'metered',
    getUrl: 'https://console.anthropic.com/settings/keys',
    envVars: Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'openai',
    label: 'OpenAI / Codex',
    unlocks: 'Codex CLI/TUI coding agents and OpenAI API text.',
    tier: 'metered',
    getUrl: 'https://platform.openai.com/api-keys',
    envVars: Object.freeze(['OPENAI_API_KEY']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'google',
    label: 'Google / Gemini',
    unlocks: 'Antigravity / Gemini CLI coding agents and Google AI image/text.',
    tier: 'metered',
    getUrl: 'https://aistudio.google.com/apikey',
    envVars: Object.freeze(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'xai',
    label: 'xAI / Grok',
    unlocks: 'Grok CLI/TUI coding agents and grok image/video.',
    tier: 'metered',
    getUrl: 'https://console.x.ai/',
    envVars: Object.freeze(['XAI_API_KEY', 'GROK_API_KEY']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'topaz', label: 'Topaz Labs', privateStore: true,
    unlocks: 'Optional cloud video enhancement.', tier: 'metered',
    getUrl: 'https://account.topazlabs.com/manage-api', envVars: Object.freeze(['TOPAZ_API_KEY']),
    settingsPath: 'videoGen.topaz.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'elevenlabs', label: 'ElevenLabs', privateStore: true,
    unlocks: 'Spoken lines for Film cues, charged to your own ElevenLabs plan.', tier: 'metered',
    getUrl: 'https://elevenlabs.io/app/settings/api-keys', envVars: Object.freeze(['ELEVENLABS_API_KEY']),
    settingsPath: 'elevenlabs.apiKey', configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'civitai',
    privateStore: true,
    label: 'CivitAI',
    unlocks: 'LoRA and checkpoint downloads from civitai.com.',
    tier: 'free',
    getUrl: 'https://civitai.com/user/account',
    envVars: Object.freeze(['CIVITAI_API_KEY']),
    settingsPath: 'civitai.apiKey',
    configurePath: '/models/loras',
  }),
  Object.freeze({
    id: 'telegram',
    privateStore: true,
    label: 'Telegram',
    unlocks: 'Outbound Telegram notifications and the MCP bridge bot.',
    tier: 'free',
    getUrl: 'https://t.me/BotFather',
    envVars: Object.freeze(['TELEGRAM_BOT_TOKEN']),
    settingsPath: 'secrets.telegram.token',
    configurePath: '/settings/telegram',
  }),
  Object.freeze({
    id: 'telegram-user',
    privateStore: true,
    label: 'Telegram account API',
    unlocks: 'Pairing your own Telegram accounts in Messages. Paste API_ID:API_HASH from my.telegram.org.',
    tier: 'free',
    getUrl: 'https://my.telegram.org/apps',
    envVars: Object.freeze([]),
    settingsPath: 'secrets.telegramUser.apiKey',
    configurePath: '/settings/credentials',
  }),
  Object.freeze({
    id: 'slack-apps',
    privateStore: true,
    label: 'Slack workspace apps',
    unlocks: 'Pair Slack workspaces in Messages with your own apps. Enter a JSON array of profiles containing name, clientId and clientSecret.',
    tier: 'free',
    getUrl: 'https://api.slack.com/apps',
    envVars: Object.freeze([]),
    settingsPath: 'secrets.slack.apps',
    configurePath: '/settings/credentials',
    keyFile: '.json',
  }),
  Object.freeze({
    id: 'jira',
    label: 'JIRA',
    unlocks: 'Sprint boards, ticket triage, and JIRA reports.',
    tier: 'metered',
    getUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens',
    envVars: Object.freeze([]),
    settingsPath: null,
    configurePath: '/devtools/jira',
    feature: 'jira',
  }),
  Object.freeze({
    id: 'datadog',
    label: 'DataDog',
    unlocks: 'Error-monitoring dashboards for apps wired to a DataDog instance.',
    tier: 'metered',
    getUrl: 'https://app.datadoghq.com/organization-settings/api-keys',
    envVars: Object.freeze([]),
    settingsPath: null,
    configurePath: '/devtools/datadog',
    feature: 'datadog',
  }),
  Object.freeze({
    id: 'spotify',
    label: 'Spotify',
    unlocks: 'Listening-history ingest for Brain / Digital Twin taste.',
    tier: 'free',
    getUrl: 'https://developer.spotify.com/dashboard',
    envVars: Object.freeze([]),
    settingsPath: null,
    configurePath: '/brain/spotify',
  }),
  Object.freeze({
    id: 'youtube',
    label: 'YouTube',
    unlocks: 'Watch-history ingest from a signed-in managed browser.',
    tier: 'free',
    getUrl: 'https://www.youtube.com/',
    envVars: Object.freeze([]),
    settingsPath: 'youtube.enabled',
    configurePath: '/brain/youtube',
  }),
  Object.freeze({
    id: 'signal',
    label: 'Signal',
    unlocks: 'Local Signal Desktop chat ingest for Tribe and the life timeline.',
    tier: 'none',
    getUrl: 'https://signal.org/download/',
    envVars: Object.freeze(['SIGNAL_DIR', 'SIGNAL_CONFIG_PATH', 'SIGNAL_KEYCHAIN_PASSWORD']),
    settingsPath: null,
    configurePath: '/messages/signal',
  }),
  Object.freeze({
    id: 'stacker-news',
    label: 'Stacker News',
    unlocks: 'Territory stewardship, item ingest, and approved SN actions.',
    tier: 'free',
    getUrl: 'https://stacker.news/settings',
    envVars: Object.freeze([]),
    settingsPath: null,
    configurePath: '/stacker-news',
  }),
  Object.freeze({
    id: 'mortalloom',
    label: 'MortalLoom',
    unlocks: 'iCloud MortalLoom.json import into Health tracking.',
    tier: 'none',
    getUrl: null,
    envVars: Object.freeze([]),
    settingsPath: 'mortalloom.path',
    configurePath: '/settings/mortalloom',
    feature: 'health',
  }),
  Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    unlocks: 'cursor-agent CLI coding agents.',
    tier: 'metered',
    getUrl: 'https://cursor.com/dashboard',
    envVars: Object.freeze(['CURSOR_API_KEY']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'kimi',
    label: 'Kimi / Moonshot',
    unlocks: 'Kimi Code CLI/TUI coding agents.',
    tier: 'metered',
    getUrl: 'https://platform.moonshot.ai/console/api-keys',
    envVars: Object.freeze(['KIMI_API_KEY', 'MOONSHOT_API_KEY']),
    settingsPath: null,
    configurePath: '/ai',
  }),
  Object.freeze({
    id: 'eidoverse-visitor-token',
    privateStore: true,
    label: 'Eidoverse Visitor Bridge',
    unlocks: 'The managed-visitor broker\'s shared host credential, letting an app the owner explicitly provisions (e.g. Fly Garden) admit a paused body into an allowlisted Eidoverse world.',
    tier: 'none',
    getUrl: null,
    envVars: Object.freeze(['PORTOS_EIDOVERSE_VISITOR_TOKEN']),
    settingsPath: 'secrets.eidoverse.visitorToken',
    configurePath: '/settings/credentials',
    feature: 'eidoverse',
  }),
  Object.freeze({
    id: 'stitch', label: 'Google Stitch', privateStore: true,
    unlocks: 'Daily PortOS Metrics reporting to your Stitch Loop workspace. Sign in with Google on the reporting card; a key is only a fallback.',
    tier: 'none',
    // Its reporter reads STITCH_API_KEY from the install `.env` itself.
    readsEnvFile: true,
    getUrl: 'https://stitch.withgoogle.com', envVars: Object.freeze(['STITCH_API_KEY']),
    settingsPath: 'portosMetricsStitch.apiKey', configurePath: '/insights/portos-metrics',
    feature: 'stitch-loop',
  }),
]);

export const CREDENTIAL_IDS = Object.freeze(CREDENTIALS.map((credential) => credential.id));

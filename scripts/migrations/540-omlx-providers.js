/** Install the disabled oMLX presets on existing PortOS installs without starting or downloading anything. */

import { makeProviderSeedMigration } from './_lib.js';

const DEFS = [
  {
    "id": "omlx",
    "name": "oMLX (local)",
    "type": "api",
    "endpoint": "http://127.0.0.1:8003/v1",
    "apiKey": "",
    "omlxBacked": true,
    "models": [
      "ajax-9b-4bit",
      "ajax-9b-8bit"
    ],
    "defaultModel": "ajax-9b-4bit",
    "timeout": 600000,
    "enabled": false,
    "envVars": {},
    "secretEnvVars": []
  },
  {
    "id": "opencode-omlx",
    "name": "OpenCode · oMLX (local)",
    "type": "cli",
    "command": "opencode",
    "args": [
      "run"
    ],
    "endpoint": "http://127.0.0.1:8003/v1",
    "apiKey": "",
    "omlxBacked": true,
    "models": [
      "ajax-9b-4bit",
      "ajax-9b-8bit"
    ],
    "defaultModel": "ajax-9b-4bit",
    "timeout": 900000,
    "enabled": false,
    "envVars": {
      "OPENCODE_CONFIG_CONTENT": "{\"permission\":\"allow\",\"provider\":{\"omlx\":{\"npm\":\"@ai-sdk/openai-compatible\",\"name\":\"oMLX (local)\",\"options\":{\"baseURL\":\"http://127.0.0.1:8003/v1\"}}}}"
    },
    "secretEnvVars": [],
    "headlessArgs": []
  },
  {
    "id": "opencode-omlx-tui",
    "name": "OpenCode · oMLX TUI (local)",
    "type": "tui",
    "command": "opencode",
    "args": [],
    "endpoint": "http://127.0.0.1:8003/v1",
    "apiKey": "",
    "omlxBacked": true,
    "models": [
      "ajax-9b-4bit",
      "ajax-9b-8bit"
    ],
    "defaultModel": "ajax-9b-4bit",
    "timeout": 900000,
    "enabled": false,
    "envVars": {
      "OPENCODE_CONFIG_CONTENT": "{\"permission\":\"allow\",\"provider\":{\"omlx\":{\"npm\":\"@ai-sdk/openai-compatible\",\"name\":\"oMLX (local)\",\"options\":{\"baseURL\":\"http://127.0.0.1:8003/v1\"}}}}"
    },
    "secretEnvVars": [],
    "tuiPromptDelayMs": 2500
  }
];

export default makeProviderSeedMigration({ label: 'oMLX', defs: DEFS });

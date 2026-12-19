#!/bin/sh
set -eu
: "${PGHOST:?A PostgreSQL service is required}"
: "${PGPASSWORD:?Set a private database password}"
: "${PORTOS_PILOT_APP_PASSWORD:?Set a private pilot app password}"
node scripts/setup-data.js
node --input-type=module <<'JS'
import { close } from './server/lib/db.js';
import { updateSettingsWith } from './server/services/settings.js';
import { isAuthEnabled, setPassword } from './server/services/auth.js';
if (!(await isAuthEnabled())) {
  // A fresh pilot starts without model traffic. Preserve an explicit choice.
  await updateSettingsWith(settings => settings.embeddings ? settings
    : { ...settings, embeddings: { provider: 'none', model: null } }, { skipUnchanged: true });
  await setPassword({ newPassword: process.env.PORTOS_PILOT_APP_PASSWORD });
}
await close();
process.exit(0);
JS
unset PORTOS_PILOT_APP_PASSWORD
exec node server/start.js

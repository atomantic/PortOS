/**
 * PortOS's owned HTTP framework: an Express-5-shaped `createApp()` with `json`, `raw`, `static` and `Router`, no third-party code.
 *
 * Call sites switch by import specifier only: the default export is callable
 * like `express()` and carries `.json`, `.raw`, `.static` and `.Router`, and
 * the same names are exported individually (`import { Router } from ...`).
 * `parity.test.js` holds the behaviour to express 5.3.0's recorded answers;
 * `http.test.js` pins the deliberate differences (no `X-Powered-By`, 415 for
 * UTF-32/UTF-7 JSON, no urlencoded parser) and what a socket test cannot reach.
 */

import { createApp } from './app.js';
import { json, raw } from './bodyParsers.js';
import { Router } from './router.js';
import { serveStatic } from './staticFiles.js';

const http = Object.assign(createApp, { json, raw, static: serveStatic, Router });

export { createApp, json, raw, Router, serveStatic as static };
export default http;

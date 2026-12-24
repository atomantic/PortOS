/**
 * Local launch helpers: open the app in an editor, in Xcode, or
 * in the OS file manager. Each spawns a detached child process.
 *
 *   POST /:id/open-editor → { success, command, path }
 *   POST /:id/open-folder → { success, path }
 *   POST /:id/open-xcode  → { success, path }
 */

import { Router } from '../../lib/http/index.js';
import { spawn } from '../../lib/childProcess.js';
import { basename, join } from 'node:path';
import { ALLOWED_EDITORS, validateEditorCommand } from '../../lib/commandSecurity.js';
import { resolveWindowsExecutable, prepareWindowsSafeSpawn } from '../../lib/aiToolkit/internal/windowsSafeSpawn.js';
import { asyncHandler, ServerError } from '../../lib/errorHandler.js';
import { deriveProjectInfo } from '../../services/xcodeScripts.js';
import { loadApp, pathExists } from './shared.js';

const router = Router();

/**
 * Spawn a detached launcher and drop it. Every launch route responds as soon as
 * the child is handed off, so a spawn failure (binary missing, no desktop
 * session) has no request left to fail — but an unlistened `error` event on a
 * ChildProcess is an uncaught exception that takes the server down, so it is
 * logged instead.
 */
function spawnDetached(cmd, args, options = {}) {
  const child = spawn(cmd, args, {
    detached: true,
    stdio: 'ignore',
    ...options
  });
  child.on('error', (err) => console.error(`❌ Failed to launch '${cmd}': ${err.message}`));
  child.unref();
}

/**
 * Hand a path to the OS's default handler. `open`/`explorer`/`xdg-open` all take
 * the path as their only argument, so folder-opening and project-opening share
 * this one launcher.
 */
function openWithSystemHandler(targetPath) {
  const cmd = process.platform === 'darwin'
    ? 'open'
    : process.platform === 'win32' ? 'explorer' : 'xdg-open';

  spawnDetached(cmd, [targetPath]);
}

/**
 * Resolve an allowlisted editor identifier into a `{ command, args }` pair safe
 * to spawn with `shell: false`. Always passes the fixed literal `['.']` argument
 * (zero user-controlled tokens). On Windows, resolves `.exe`/`.cmd` shims on
 * `PATH` so `.exe` launches directly and `.cmd`/`.bat` shims invoke `cmd.exe /c`
 * without enabling `shell: true`.
 */
export function resolveEditorLaunch(editor, { isWin32 = process.platform === 'win32', env = process.env } = {}) {
  if (!isWin32) {
    return { command: editor, args: ['.'] };
  }
  const resolved = resolveWindowsExecutable(editor, true, env) || editor;
  return prepareWindowsSafeSpawn(resolved, ['.'], true, env);
}

// POST /api/apps/:id/open-editor - Open app in editor
router.post('/:id/open-editor', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  let editor = 'code';
  let displayCommand = 'code .';
  if (app.editorCommand !== undefined && app.editorCommand !== null) {
    const check = validateEditorCommand(app.editorCommand);
    if (!check.valid) {
      throw new ServerError(check.error, {
        status: 400,
        code: check.code,
        ...(check.code === 'INVALID_EDITOR' ? { context: { allowedEditors: Array.from(ALLOWED_EDITORS) } } : {})
      });
    }
    if (check.editor) {
      editor = check.editor;
      displayCommand = app.editorCommand.trim();
    }
  }

  const { command, args } = resolveEditorLaunch(editor);

  spawnDetached(command, args, {
    cwd: app.repoPath,
    shell: false
  });

  res.json({ success: true, command: displayCommand, path: app.repoPath });
}));

// POST /api/apps/:id/open-folder - Open app folder in file manager
router.post('/:id/open-folder', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  openWithSystemHandler(app.repoPath);

  res.json({ success: true, path: app.repoPath });
}));

// POST /api/apps/:id/open-xcode - Open the app's Xcode workspace/project
//
// The project filename is resolved server-side (project.yml `name:` → the
// `*.xcodeproj` on disk → the sanitized app name) rather than guessed from the
// display name on the client, and the project is opened on the machine Xcode is
// installed on — so this still works when the click comes from a phone.
router.post('/:id/open-xcode', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;

  if (!await pathExists(app.repoPath)) {
    throw new ServerError('App path does not exist', { status: 400, code: 'PATH_NOT_FOUND' });
  }

  const { targetName } = await deriveProjectInfo(app.repoPath, app.name);

  // In preference order: a workspace supersedes the project it wraps (CocoaPods
  // / multi-project setups), and a plain SPM package (`swift` apps, which have
  // no .xcodeproj at all) opens in Xcode straight from its manifest.
  const candidates = [`${targetName}.xcworkspace`, `${targetName}.xcodeproj`, 'Package.swift'];

  let projectPath = null;
  for (const candidate of candidates) {
    const fullPath = join(app.repoPath, candidate);
    if (await pathExists(fullPath)) {
      projectPath = fullPath;
      break;
    }
  }

  if (!projectPath) {
    throw new ServerError(
      `No Xcode project in ${app.repoPath} — looked for ${candidates.join(', ')}`,
      { status: 404, code: 'XCODE_PROJECT_NOT_FOUND', context: { targetName, repoPath: app.repoPath } }
    );
  }

  openWithSystemHandler(projectPath);

  console.log(`📱 Opened Xcode project for ${app.name}: ${basename(projectPath)}`);
  res.json({ success: true, path: projectPath });
}));

export default router;

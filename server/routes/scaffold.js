import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { Router } from '../lib/http/index.js';
import { writeFile, readdir, stat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname, resolve, sep } from 'node:path';
import { exec } from '../lib/childProcess.js';
import { runCliBounded } from '../lib/runCliBounded.js';
import { promisify } from 'node:util';
import { platform } from 'node:os';
import { createApp, notifyAppsChanged } from '../services/apps.js';
import { allocatePorts } from '../services/ports.js';
import { parseEcosystemFromPath } from '../services/streamingDetect.js';
import { ecosystemAppFields } from '../lib/ecosystemProcessPorts.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { ensureDir, expandHome } from '../lib/fileUtils.js';
import { assertAllowedWorkspaceDir } from '../lib/workspaceRoots.js';
import { scaffoldVite } from './scaffoldVite.js';
import { scaffoldExpress } from './scaffoldExpress.js';
import { scaffoldXcode } from '../services/xcodeScaffold.js';
import { toTargetName } from '../services/xcodeScripts.js';
import { scaffoldPortOS } from './scaffoldPortOS.js';
import { scaffoldDirectoriesQuerySchema, scaffoldSchema, scaffoldTemplateCreateBodySchema } from '../lib/scaffoldValidation.js';

const execAsync = promisify(exec);

// Bound dependency installs so a stalled registry can't strand the request.
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

const router = Router();

// GET /api/scaffold/directories - Browse directories for directory picker.
// Operator-only (HOST_CONTROL_GET_ROUTES): it enumerates any readable host
// directory, so the workspace roots that scope POST / below do not apply.
router.get('/directories', asyncHandler(async (req, res) => {
  const { path: dirPath, includeFiles } = validateRequest(scaffoldDirectoriesQuerySchema, req.query);

  // Default to parent of PortOS project if no path provided
  const defaultPath = resolve(join(import.meta.dirname, '../../..'));
  let targetPath;
  if (!dirPath) {
    targetPath = defaultPath;
  } else if (dirPath === '~' || dirPath.startsWith('~/') || dirPath.startsWith('~\\')) {
    // expandHome covers `~`, `~/foo`, and `~\foo` (Windows); embedded `~`
    // chars (e.g. `iCloud~md~obsidian`) fall through to the else branch.
    targetPath = resolve(expandHome(dirPath));
  } else {
    targetPath = resolve(dirPath);
  }

  // Validate path exists and is a directory
  if (!existsSync(targetPath)) {
    throw new ServerError('Directory does not exist', {
      status: 400,
      code: 'INVALID_PATH'
    });
  }

  const stats = await stat(targetPath);
  if (!stats.isDirectory()) {
    throw new ServerError('Path is not a directory', {
      status: 400,
      code: 'NOT_A_DIRECTORY'
    });
  }

  // Read directory contents
  const entries = await readdir(targetPath, { withFileTypes: true });
  const directories = entries
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => ({
      name: entry.name,
      path: join(targetPath, entry.name)
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  // Get parent directory info
  const parentPath = dirname(targetPath);
  const canGoUp = parentPath !== targetPath; // Can't go above root

  // On Windows, include available drive letters so users can navigate between drives
  let drives = null;
  if (platform() === 'win32') {
    // Only check common drive letters (C-Z) to avoid slow floppy/network drives (A-B)
    drives = [];
    for (let i = 67; i <= 90; i++) {
      const letter = String.fromCharCode(i);
      const drivePath = `${letter}:${sep}`;
      try { if (existsSync(drivePath)) drives.push(drivePath); } catch { /* skip inaccessible drives */ }
    }
  }

  res.json({
    currentPath: targetPath,
    parentPath: canGoUp ? parentPath : null,
    directories,
    ...(includeFiles === 'true' && { files: entries
      .filter(entry => (entry.isFile() || entry.isSymbolicLink()) && !entry.name.startsWith('.'))
      .map(entry => ({ name: entry.name, path: join(targetPath, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name)) }),
    ...(drives && { drives })
  });
}));

// GET /api/scaffold/templates - List available templates
router.get('/templates', asyncHandler(async (req, res) => {
  const templates = [
    {
      id: 'portos-stack',
      name: 'PortOS Stack',
      description: 'Express + React + Vite with Tailwind, PM2, AI providers, and GitHub Actions CI/CD',
      type: 'portos-stack',
      icon: 'layers',
      builtIn: true,
      features: ['Express.js API', 'React + Vite frontend', 'Tailwind CSS', 'PM2 ecosystem', 'AI Provider Integration', 'GitHub Actions CI/CD', 'Collapsible nav layout'],
      ports: { ui: true, api: true }
    },
    {
      id: 'vite-express',
      name: 'Vite + Express',
      description: 'Full-stack with React frontend and Express API',
      type: 'vite+express',
      icon: 'code',
      features: ['React + Vite', 'Express.js API', 'CORS configured'],
      ports: { ui: true, api: true }
    },
    {
      id: 'vite-react',
      name: 'Vite + React',
      description: 'React app with Vite bundler',
      type: 'vite',
      icon: 'globe',
      features: ['React', 'Vite bundler', 'Fast HMR'],
      ports: { ui: true, api: false }
    },
    {
      id: 'express-api',
      name: 'Express API',
      description: 'Node.js Express API server',
      type: 'single-node-server',
      icon: 'server',
      features: ['Express.js', 'CORS', 'Health endpoint'],
      ports: { ui: false, api: true }
    },
    {
      id: 'ios-native',
      name: 'iOS Native App',
      description: 'SwiftUI + XcodeGen with TestFlight deploy script',
      type: 'ios-native',
      icon: 'smartphone',
      features: ['SwiftUI', 'SwiftData', 'XcodeGen', 'TestFlight CI/CD', 'On-device processing'],
      ports: { ui: false, api: false }
    },
    {
      id: 'xcode-multiplatform',
      name: 'Xcode Multi-Platform',
      description: 'SwiftUI app for iOS + macOS + watchOS with deploy & screenshot scripts',
      type: 'xcode',
      icon: 'monitor-smartphone',
      features: ['SwiftUI', 'iOS + macOS + watchOS', 'XcodeGen', 'TestFlight Deploy', 'Screenshot Automation', 'UI Tests'],
      ports: { ui: false, api: false }
    }
  ];

  res.json(templates);
}));

// POST /api/scaffold/templates/create - User-friendly template creation
router.post('/templates/create', asyncHandler(async (req, res) => {
  const { templateId, name, targetPath, ...options } = validateRequest(scaffoldTemplateCreateBodySchema, req.body);

  // Map to scaffold endpoint format; undefined options are dropped by JSON-less
  // forwarding and re-defaulted by scaffoldSchema.
  const scaffoldData = {
    name,
    template: templateId,
    parentDir: targetPath,
    ...options
  };

  // Reuse scaffold logic
  req.body = scaffoldData;
  // Forward to scaffold endpoint logic (call the same handler)
  return scaffoldApp(req, res);
}));

// Shared scaffold logic
async function scaffoldApp(req, res) {
  // Validate + normalize the COMPLETE request before ANY filesystem write or
  // subprocess spawn: unknown templates and out-of-range ports are rejected
  // deterministically here, so no target directory or resource is allocated
  // for a request the route can't fulfill (issue #2390).
  const parsed = validateRequest(scaffoldSchema, req.body);
  const { name, template, parentDir, createGitHubRepo, githubOrg } = parsed;
  // uiPort/apiPort are reassigned by the auto-allocator below, so they need
  // their own mutable bindings.
  let { uiPort, apiPort } = parsed;

  // Auto-allocate ports if not provided
  const templateNeedsPorts = {
    'portos-stack': { api: true, ui: true },
    'vite-express': { api: true, ui: true },
    'vite-react': { api: false, ui: true },
    'express-api': { api: true, ui: false },
    'ios-native': { api: false, ui: false },
    'xcode-multiplatform': { api: false, ui: false }
  };

  const needs = templateNeedsPorts[template] || { api: false, ui: false };
  if ((needs.api && !apiPort) || (needs.ui && !uiPort)) {
    const needsApiPort = needs.api && !apiPort;
    const needsUiPort = needs.ui && !uiPort;
    const explicitlyAssignedPorts = [apiPort, uiPort].filter(Boolean);
    const allocated = await allocatePorts(
      Number(needsApiPort) + Number(needsUiPort),
      explicitlyAssignedPorts
    );
    if (allocated.length !== Number(needsApiPort) + Number(needsUiPort)
      || allocated.some((port) => explicitlyAssignedPorts.includes(port))) {
      throw new ServerError('No available ports found for application scaffolding', {
        status: 409,
        code: 'NO_PORTS_AVAILABLE'
      });
    }
    let nextPort = 0;
    if (needsApiPort) apiPort = allocated[nextPort++];
    if (needsUiPort) uiPort = allocated[nextPort];
  }

  // Sanitize name for directory
  // Trim edge hyphens so a name like "--public" can't become a dir/repo arg that reads as a flag.
  const dirName = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
  const repoPath = join(parentDir, dirName);

  assertAllowedWorkspaceDir(parentDir, {
    field: 'parentDir',
    invalidCode: 'INVALID_PARENT',
    missingMessage: 'Parent directory does not exist',
    // The target path is built from the original parent.
    checkRawPath: true,
  });

  // Check target doesn't exist
  if (existsSync(repoPath)) {
    throw new ServerError('Directory already exists', {
      status: 400,
      code: 'DIR_EXISTS'
    });
  }

  const steps = [];
  const addStep = (name, status, error = null) => {
    steps.push({ name, status, error, timestamp: Date.now() });
  };

  // Create directory. Everything from here until the app is registered runs
  // under a rollback guard: a failed attempt must not leave a partial directory
  // behind, or a retry with the same name is blocked by DIR_EXISTS.
  await ensureDir(repoPath);
  addStep('Create directory', 'done');

  let app;
  try {
    app = await buildAndRegisterApp({ name, template, dirName, repoPath, uiPort, apiPort, createGitHubRepo, githubOrg, addStep });
  } catch (err) {
    await rm(repoPath, { recursive: true, force: true })
      .catch(rmErr => console.error(`❌ Failed to clean up partial scaffold ${repoPath}: ${rmErr.message}`));
    console.error(`❌ Scaffold of ${dirName} failed, removed partial directory: ${err.message}`);
    throw err;
  }

  notifyAppsChanged('create', app.id);
  addStep('Register in PortOS', 'done');

  res.json({
    success: true,
    app,
    repoPath,
    steps
  });
}

// Generate template files, install, git-init, and register the app. Returns the
// registered app; throws before registration on any failure so the caller can
// roll back the directory.
async function buildAndRegisterApp({ name, template, dirName, repoPath, uiPort, apiPort, createGitHubRepo, githubOrg, addStep }) {

  // Generate project files based on template
  if (template === 'vite-react' || template === 'vite-express') {
    await scaffoldVite({ repoPath, dirName, template, addStep });
  } else if (template === 'express-api') {
    await scaffoldExpress(repoPath, dirName, apiPort, addStep);
  } else if (template === 'ios-native') {
    await scaffoldXcode(repoPath, name, dirName, addStep, { platforms: ['ios'] });
  } else if (template === 'xcode-multiplatform') {
    await scaffoldXcode(repoPath, name, dirName, addStep);
  } else if (template === 'portos-stack') {
    await scaffoldPortOS({ repoPath, name, dirName, uiPort, apiPort, addStep });
  }

  // Create .env file
  const envContent = [
    uiPort && `VITE_PORT=${uiPort}`,
    apiPort && `PORT=${apiPort}`
  ].filter(Boolean).join('\n');

  if (envContent) {
    await writeFile(join(repoPath, '.env'), envContent + '\n');
    addStep('Create .env', 'done');
  }

  // Create PM2 ecosystem file with proper PORTS constant pattern
  let ecosystemContent;

  if (template === 'portos-stack') {
    ecosystemContent = `// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const PORTS = {
  API: ${apiPort},    // Express API server
  UI: ${uiPort}       // Vite dev server (client)
};

module.exports = {
  PORTS, // Export for other configs to reference

  apps: [
    {
      name: '${dirName}-server',
      script: 'server/index.js',
      cwd: __dirname,
      interpreter: 'node',
      env: {
        NODE_ENV: 'development',
        PORT: PORTS.API,
        HOST: '0.0.0.0'
      },
      watch: false
    },
    {
      name: '${dirName}-ui',
      script: 'node_modules/.bin/vite',
      cwd: \`\${__dirname}/client\`,
      args: \`--host 0.0.0.0 --port \${PORTS.UI}\`,
      env: {
        NODE_ENV: 'development',
        VITE_PORT: PORTS.UI
      },
      watch: false
    }
  ]
};
`;
  } else if (template === 'vite-express') {
    ecosystemContent = `// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const PORTS = {
  API: ${apiPort},    // Express API server
  UI: ${uiPort}       // Vite dev server
};

module.exports = {
  PORTS,

  apps: [
    {
      name: '${dirName}-ui',
      script: 'npm',
      args: \`run dev -- --host 0.0.0.0 --port \${PORTS.UI}\`,
      cwd: __dirname,
      env: {
        VITE_PORT: PORTS.UI
      }
    },
    {
      name: '${dirName}-api',
      script: 'server/index.js',
      cwd: __dirname,
      env: {
        PORT: PORTS.API
      }
    }
  ]
};
`;
  } else if (template === 'vite-react') {
    ecosystemContent = `// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const PORTS = {
  UI: ${uiPort}       // Vite dev server
};

module.exports = {
  PORTS,

  apps: [
    {
      name: '${dirName}',
      script: 'npm',
      args: \`run dev -- --host 0.0.0.0 --port \${PORTS.UI}\`,
      cwd: __dirname,
      env: {
        VITE_PORT: PORTS.UI
      }
    }
  ]
};
`;
  } else if (template === 'express-api') {
    ecosystemContent = `// =============================================================================
// Port Configuration - All ports defined here as single source of truth
// =============================================================================
const PORTS = {
  API: ${apiPort}     // Express API server
};

module.exports = {
  PORTS,

  apps: [
    {
      name: '${dirName}',
      script: 'index.js',
      cwd: __dirname,
      env: {
        PORT: PORTS.API
      }
    }
  ]
};
`;
  }

  if (ecosystemContent) {
    await writeFile(join(repoPath, 'ecosystem.config.cjs'), ecosystemContent);
    addStep('Create PM2 config', 'done');
  }

  // Run npm install (skip for Xcode projects — no npm)
  if (template !== 'ios-native' && template !== 'xcode-multiplatform') {
    const installCmd = template === 'portos-stack' ? 'npm run install:all' : 'npm install';
    const { stderr: installErr } = await execAsync(installCmd, { cwd: repoPath, timeout: INSTALL_TIMEOUT_MS })
      .catch(err => ({ stderr: err.message }));

    if (installErr && !installErr.includes('npm warn')) {
      addStep('npm install', 'error', installErr);
    } else {
      addStep('npm install', 'done');
    }
  }

  // Initialize git
  const runGit = async (args) => {
    const result = await runCliBounded('git', args, {
      cwd: repoPath,
      timeoutMs: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.code !== 0) {
      throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || result.stdout.trim() || `exited with code ${result.code}`}`);
    }
  };
  await runGit(['init']);

  // Create .gitignore (the Vite templates write their own)
  let gitignoreContent;
  if (template === 'ios-native' || template === 'xcode-multiplatform') {
    gitignoreContent = `# Build output
build/
.build/
DerivedData/

# Environment files
.env

# Screenshots config (generated by take_screenshots.sh)
.screenshot_config.json

# OS files
.DS_Store

# IDE
*.swp
*.swo
xcuserdata/
*.xcworkspace
`;
  } else if (template === 'portos-stack') {
    gitignoreContent = `# Dependencies
node_modules/

# Build output
dist/
build/

# Environment files
.env
.env.local
.env.*.local

# Logs
logs/
*.log
npm-debug.log*

# OS files
.DS_Store
Thumbs.db

# IDE
.idea/
.vscode/
*.swp
*.swo

# PM2
.pm2/
`;
  } else if (template === 'express-api') {
    gitignoreContent = 'node_modules\n.env\ndist\n';
  }

  if (gitignoreContent) await writeFile(join(repoPath, '.gitignore'), gitignoreContent);
  await runGit(['add', '-A']);
  await runGit(['commit', '-m', 'Initial commit']);
  addStep('Initialize git', 'done');

  // Create GitHub repo if requested
  if (createGitHubRepo) {
    // Security: Use spawn with array args to prevent shell injection from githubOrg/dirName
    const repoName = githubOrg ? `${githubOrg}/${dirName}` : dirName;
    const ghArgs = ['repo', 'create', repoName, '--source=.', '--push', '--private'];

    const result = await runCliBounded('gh', ghArgs, {
      cwd: repoPath,
      timeoutMs: 60_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...withoutServerSecretsEnv(), GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' },
    });

    if (result.code !== 0) {
      addStep('Create GitHub repo', 'error', result.stderr.trim() || result.stdout.trim() || `gh repo create exited with code ${result.code}`);
    } else {
      addStep('Create GitHub repo', 'done');
    }
  }

  // Register in PortOS
  const templateToType = {
    'portos-stack': 'portos-stack',
    'vite-react': 'vite',
    'vite-express': 'vite+express',
    'express-api': 'single-node-server',
    'ios-native': 'ios-native',
    'xcode-multiplatform': 'xcode'
  };

  const webTemplate = ['portos-stack', 'vite-express', 'vite-react'].includes(template);
  const nativeTemplate = template === 'ios-native' || template === 'xcode-multiplatform';
  let startCmds = [template === 'vite-express' ? 'npm run dev:all' : 'npm run dev'];
  let buildCmd;

  if (nativeTemplate) {
    const tn = toTargetName(name);
    startCmds = [`open ${tn}.xcodeproj`];
    buildCmd = `xcodebuild build -project ${tn}.xcodeproj -scheme ${tn} -destination 'platform=iOS Simulator,name=iPhone 16' CODE_SIGNING_ALLOWED=NO`;
  }

  let runtimeFields = {
    uiPort: uiPort || null,
    apiPort: apiPort || null,
    pm2ProcessNames: nativeTemplate ? [] : [dirName]
  };
  if (webTemplate) {
    const { processes } = await parseEcosystemFromPath(repoPath);
    runtimeFields = ecosystemAppFields(processes);
    buildCmd = 'npm run build';
  }

  const app = await createApp({
    name,
    repoPath,
    type: templateToType[template] || 'unknown',
    ...runtimeFields,
    buildCommand: buildCmd,
    startCommands: startCmds,
    envFile: '.env'
  });

  return app;
}

// POST /api/scaffold - Create a new app from template
router.post('/', asyncHandler(scaffoldApp));

export default router;

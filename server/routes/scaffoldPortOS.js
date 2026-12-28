import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL } from '../lib/aiToolkit/internal/ollamaBacked.js';
import { atomicWrite, ensureDir, ensureDirs } from '../lib/fileUtils.js';
import { writeAgentInstructions } from '../lib/agent/agentInstructionsFile.js';
import { CORS_SNIPPET, buildDevRunnerSnippet, buildServeUiSnippet, readScaffoldVersions } from '../lib/scaffoldSnippets.js';

// A caret on a 0.x range admits only patch releases (^0.1.0 never reaches 0.2.0),
// so this must name the current published minor when the toolkit releases one.
// Verified against portos-ai-toolkit@0.8.4: supports Express ^5.2.1 and Zod ^4.3.6,
// but its peerDependencies still require react/react-dom ^18.3.1. Keep React pinned
// to ^18.3.1 here so plain `npm install` succeeds without ERESOLVE until a published
// toolkit release declares React 19 peer support.
export const AI_TOOLKIT_RANGE = '^0.8.4';
export const AI_TOOLKIT_REACT_RANGE = '^18.3.1';

export async function scaffoldPortOS({ repoPath, name, dirName, uiPort, apiPort, addStep }) {
  const versions = await readScaffoldVersions();
  const clientDir = join(repoPath, 'client');
  const serverDir = join(repoPath, 'server');
  const workflowsDir = join(repoPath, '.github/workflows');

  await ensureDirs([clientDir, serverDir, workflowsDir]);

  // === Root package.json ===
  const rootPkg = {
    name: dirName,
    version: '0.1.0',
    private: true,
    description: `${name} - built with PortOS Stack`,
    type: 'module',
    engines: {
      node: versions.nodeEngine
    },
    scripts: {
      'dev': 'node scripts/dev.js',
      'dev:server': 'cd server && npm run dev',
      'dev:client': 'cd client && npm run dev',
      'build': 'cd client && npm run build',
      'start': 'cd server && npm start',
      'install:all': 'cd client && npm install && cd ../server && npm install',
      'test': 'cd server && npm test'
    }
  };
  await atomicWrite(join(repoPath, 'package.json'), rootPkg);
  await ensureDir(join(repoPath, 'scripts'));
  await writeFile(join(repoPath, 'scripts', 'dev.js'), buildDevRunnerSnippet(['dev:server', 'dev:client']));

  // === Client package.json ===
  const clientPkg = {
    name: `${dirName}-ui`,
    version: '0.1.0',
    private: true,
    type: 'module',
    scripts: {
      'dev': 'vite',
      'build': 'vite build',
      'preview': 'vite preview'
    },
    dependencies: {
      'lucide-react': '^0.562.0',
      'portos-ai-toolkit': AI_TOOLKIT_RANGE,
      'react': AI_TOOLKIT_REACT_RANGE,
      'react-dom': AI_TOOLKIT_REACT_RANGE,
      'react-hot-toast': '^2.6.0',
      'react-router-dom': '^7.1.1',
      'socket.io-client': '^4.8.3'
    },
    devDependencies: {
      '@tailwindcss/postcss': versions.tailwindcssPostcss,
      '@vitejs/plugin-react': versions.reactPlugin,
      'postcss': versions.postcss,
      'tailwindcss': versions.tailwindcss,
      'vite': versions.vite
    }
  };
  await atomicWrite(join(clientDir, 'package.json'), clientPkg);

  // === Client vite.config.js ===
  await writeFile(join(clientDir, 'vite.config.js'), `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import ecosystem from '../ecosystem.config.cjs';

const apiTarget = \`http://127.0.0.1:\${process.env.PORT || ecosystem.PORTS.API}\`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: Number(process.env.VITE_PORT) || ecosystem.PORTS.UI,
    strictPort: true,
    allowedHosts: ['.ts.net'],
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true
      },
      '/socket.io': {
        target: apiTarget,
        changeOrigin: true,
        ws: true
      }
    }
  }
});
`);

  // === Client postcss.config.js ===
  await writeFile(join(clientDir, 'postcss.config.js'), `export default {
  plugins: {
    '@tailwindcss/postcss': {},
  },
};
`);

  // === Client index.html ===
  await writeFile(join(clientDir, 'index.html'), `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${name}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
`);

  // === Client src files ===
  const clientSrcDir = join(clientDir, 'src');
  await ensureDir(clientSrcDir);

  await writeFile(join(clientSrcDir, 'main.jsx'), `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import App from './App';
import './index.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      <App />
      <Toaster position="bottom-right" />
    </BrowserRouter>
  </StrictMode>
);
`);

  await writeFile(join(clientSrcDir, 'App.jsx'), `import { Routes, Route, Link } from 'react-router-dom';
import { Menu, X, Home, Brain, Info } from 'lucide-react';
import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import AIProviders from './pages/AIProviders';

function HomePage() {
  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-4">Welcome to ${name}</h1>
      <p className="text-gray-400">Built with PortOS Stack</p>
    </div>
  );
}

function About() {
  return (
    <div className="p-6">
      <h1 className="text-2xl font-bold mb-4">About</h1>
      <p className="text-gray-400">Express + React + Vite + Tailwind + AI Provider Integration</p>
    </div>
  );
}

export default function App() {
  const [navOpen, setNavOpen] = useState(true);
  const location = useLocation();

  return (
    <div className="flex min-h-screen bg-app-bg text-white">
      {/* Collapsible sidebar */}
      <nav className={\`\${navOpen ? 'w-48' : 'w-12'} bg-app-card border-r border-app-border transition-all duration-200 flex flex-col\`}>
        <button
          onClick={() => setNavOpen(!navOpen)}
          className="p-3 hover:bg-app-border"
        >
          {navOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
        <div className="flex flex-col gap-1 p-2">
          <Link to="/" className={\`flex items-center gap-2 p-2 rounded hover:bg-app-border \${location.pathname === '/' ? 'bg-app-accent/20 text-app-accent' : ''}\`}>
            <Home size={18} />
            {navOpen && <span>Home</span>}
          </Link>
          <Link to="/providers" className={\`flex items-center gap-2 p-2 rounded hover:bg-app-border \${location.pathname === '/providers' ? 'bg-app-accent/20 text-app-accent' : ''}\`}>
            <Brain size={18} />
            {navOpen && <span>AI Providers</span>}
          </Link>
          <Link to="/about" className={\`flex items-center gap-2 p-2 rounded hover:bg-app-border \${location.pathname === '/about' ? 'bg-app-accent/20 text-app-accent' : ''}\`}>
            <Info size={18} />
            {navOpen && <span>About</span>}
          </Link>
        </div>
      </nav>

      {/* Main content */}
      <main className="flex-1 overflow-auto">
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/providers" element={<AIProviders />} />
          <Route path="/about" element={<About />} />
        </Routes>
      </main>
    </div>
  );
}
`);

  await writeFile(join(clientSrcDir, 'index.css'), `@import "tailwindcss";

@theme {
  --color-app-bg: #0f0f0f;
  --color-app-card: #1a1a1a;
  --color-app-border: #2a2a2a;
  --color-app-accent: #3b82f6;
  --color-app-success: #22c55e;
  --color-app-warning: #f59e0b;
  --color-app-error: #ef4444;
}

body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
}
`);

  // === Client pages ===
  const pagesDir = join(clientSrcDir, 'pages');
  await ensureDir(pagesDir);

  // AIProviders page - uses shared component from ai-toolkit
  await writeFile(join(pagesDir, 'AIProviders.jsx'), `import { AIProviders } from 'portos-ai-toolkit/client';
import toast from 'react-hot-toast';

export default function AIProvidersPage() {
  return <AIProviders onError={toast.error} colorPrefix="app" />;
}
`);

  addStep('Create client', 'done');

  // === Server package.json ===
  const serverPkg = {
    name: `${dirName}-server`,
    version: '0.1.0',
    private: true,
    type: 'module',
    engines: {
      node: versions.nodeEngine
    },
    scripts: {
      'dev': 'node --watch index.js',
      'start': 'node index.js',
      'test': 'vitest run',
      'test:watch': 'vitest'
    },
    dependencies: {
      'express': versions.express,
      'portos-ai-toolkit': AI_TOOLKIT_RANGE,
      'socket.io': '^4.8.3',
      'zod': versions.zod
    },
    devDependencies: {
      'vitest': versions.vitest
    }
  };
  await atomicWrite(join(serverDir, 'package.json'), serverPkg);

  // === Server index.js ===
  await writeFile(join(serverDir, 'index.js'), `import express from 'express';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { Server } from 'socket.io';
import { createAIToolkit } from 'portos-ai-toolkit/server';
import ecosystem from '../ecosystem.config.cjs';

// Anchored to the repo root, not the cwd: PM2 starts this from the root while
// \`npm run dev\` / \`npm start\` start it from server/.
const DATA_DIR = join(import.meta.dirname, '..', 'data');

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: { origin: '*' }
});

const PORT = process.env.PORT || ecosystem.PORTS.API;

${CORS_SNIPPET}
app.use(express.json());

// Initialize AI Toolkit with routes for providers, runs, and prompts
const aiToolkit = createAIToolkit({
  dataDir: DATA_DIR,
  screenshotsDir: join(DATA_DIR, 'screenshots'),
  io
});
aiToolkit.mountRoutes(app);

// Health endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

${buildServeUiSnippet('client/dist')}

// Socket.IO connection
io.on('connection', (socket) => {
  console.log(\`🔌 Client connected: \${socket.id}\`);
  socket.on('disconnect', () => {
    console.log(\`🔌 Client disconnected: \${socket.id}\`);
  });
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(\`🚀 Server running on port \${PORT}\`);
});
`);

  // === Server vitest.config.js ===
  await writeFile(join(serverDir, 'vitest.config.js'), `import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // A new app has no tests yet; without this \`vitest run\` exits 1 and fails CI.
    passWithNoTests: true
  }
});
`);

  addStep('Create server', 'done');

  // === Default Data (providers, etc.) ===
  const dataDir = join(repoPath, 'data');
  await ensureDir(dataDir);

  const defaultProviders = {
    activeProvider: 'claude-code',
    providers: {
      'claude-code': {
        id: 'claude-code',
        name: 'Claude Code CLI',
        type: 'cli',
        command: 'claude',
        args: ['--print'],
        models: ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-sonnet-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5'],
        defaultModel: 'claude-opus-5-6',
        lightModel: 'claude-haiku-5-5',
        mediumModel: 'claude-sonnet-5-6',
        heavyModel: 'claude-opus-5-6',
        timeout: 300000,
        enabled: true,
        envVars: {}
      },
      'codex': {
        id: 'codex',
        name: 'Codex CLI',
        type: 'cli',
        command: 'codex',
        args: [],
        models: ['codex-configured-default'],
        defaultModel: 'codex-configured-default',
        lightModel: 'codex-configured-default',
        mediumModel: 'codex-configured-default',
        heavyModel: 'codex-configured-default',
        timeout: 300000,
        enabled: true,
        envVars: {}
      },
      'lm-studio': {
        id: 'lm-studio',
        name: 'LM Studio (Local)',
        type: 'api',
        endpoint: 'http://localhost:1234/v1',
        apiKey: 'lm-studio',
        models: [],
        defaultModel: null,
        timeout: 300000,
        enabled: false,
        envVars: {}
      },
      'ollama': {
        id: 'ollama',
        name: 'Ollama (Local)',
        type: 'api',
        endpoint: DEFAULT_MANAGED_OLLAMA_OPENAI_BASE_URL,
        apiKey: '',
        models: [],
        defaultModel: null,
        timeout: 300000,
        enabled: false,
        envVars: {}
      }
    }
  };
  await atomicWrite(join(dataDir, 'providers.json'), defaultProviders);
  addStep('Create default data', 'done');

  // === GitHub Actions CI ===
  await writeFile(join(workflowsDir, 'ci.yml'), `name: CI

on:
  pull_request:
    branches: [main, dev]
  push:
    branches: [main, dev]

permissions:
  contents: write

jobs:
  test:
    runs-on: ubuntu-latest
    if: "!contains(github.event.head_commit.message, '[skip ci]')"

    strategy:
      matrix:
        node-version: [${versions.nodeMajor}.x]

    steps:
      - uses: actions/checkout@v4

      - name: Use Node.js \${{ matrix.node-version }}
        uses: actions/setup-node@v4
        with:
          node-version: \${{ matrix.node-version }}
          cache: 'npm'
          cache-dependency-path: |
            client/package-lock.json
            server/package-lock.json

      - name: Install client dependencies
        working-directory: ./client
        run: npm ci

      - name: Install server dependencies
        working-directory: ./server
        run: npm ci

      - name: Run server tests
        working-directory: ./server
        run: npm test

      - name: Build client
        working-directory: ./client
        run: npm run build

  bump-build:
    runs-on: ubuntu-latest
    needs: [test]
    if: github.event_name == 'push' && github.ref == 'refs/heads/dev' && !contains(github.event.head_commit.message, '[skip ci]')

    steps:
      - uses: actions/checkout@v4
        with:
          token: \${{ secrets.GITHUB_TOKEN }}

      - name: Configure git
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"

      - name: Bump patch version
        run: |
          CURRENT_VERSION=$(node -p "require('./package.json').version")
          MAJOR=$(echo "$CURRENT_VERSION" | cut -d. -f1)
          MINOR=$(echo "$CURRENT_VERSION" | cut -d. -f2)
          PATCH=$(echo "$CURRENT_VERSION" | cut -d. -f3)
          NEW_PATCH=$((PATCH + 1))
          NEW_VERSION="$MAJOR.$MINOR.$NEW_PATCH"
          npm version "$NEW_VERSION" --no-git-tag-version
          cd client && npm version "$NEW_VERSION" --no-git-tag-version && cd ..
          cd server && npm version "$NEW_VERSION" --no-git-tag-version && cd ..
          git add package.json client/package.json server/package.json
          for lockfile in client/package-lock.json server/package-lock.json; do
            if [ -f "$lockfile" ]; then git add "$lockfile"; fi
          done
          git commit -m "build: bump version to $NEW_VERSION [skip ci]"
          git push
`);

  // === GitHub Actions Release ===
  await writeFile(join(workflowsDir, 'release.yml'), `name: Release

on:
  push:
    branches: [main]

permissions:
  contents: write

jobs:
  release:
    runs-on: ubuntu-latest
    if: "!contains(github.event.head_commit.message, '[skip ci]')"

    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
          token: \${{ secrets.GITHUB_TOKEN }}

      - name: Use Node.js ${versions.nodeMajor}.x
        uses: actions/setup-node@v4
        with:
          node-version: ${versions.nodeMajor}.x

      - name: Configure git
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "github-actions[bot]@users.noreply.github.com"

      - name: Get version from package.json
        id: package-version
        run: echo "version=$(node -p "require('./package.json').version")" >> "$GITHUB_OUTPUT"

      - name: Check if tag exists
        id: tag-check
        run: |
          if git rev-parse "v\${{ steps.package-version.outputs.version }}" >/dev/null 2>&1; then
            echo "exists=true" >> "$GITHUB_OUTPUT"
          else
            echo "exists=false" >> "$GITHUB_OUTPUT"
          fi

      - name: Generate changelog
        id: changelog
        if: steps.tag-check.outputs.exists == 'false'
        run: |
          PREV_TAG=$(git describe --tags --abbrev=0 2>/dev/null || git rev-list --max-parents=0 HEAD)
          CHANGELOG=$(git log "$PREV_TAG"..HEAD --pretty=format:"- %s" --no-merges | grep -v "\\[skip ci\\]" | head -50)
          printf '%s\\n' "$CHANGELOG" > "$RUNNER_TEMP/release-body.md"

      - name: Create Release
        if: steps.tag-check.outputs.exists == 'false'
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          RELEASE_TAG: v\${{ steps.package-version.outputs.version }}
          TARGET_SHA: \${{ github.sha }}
        run: |
          gh release create "$RELEASE_TAG" \\
            --repo "$GITHUB_REPOSITORY" \\
            --target "$TARGET_SHA" \\
            --title "$RELEASE_TAG" \\
            --notes-file "$RUNNER_TEMP/release-body.md"

      - name: Check for dev branch
        id: dev-branch
        if: steps.tag-check.outputs.exists == 'false'
        run: |
          set +e
          git ls-remote --exit-code --heads origin dev >/dev/null
          status=$?
          set -e
          if [ "$status" -eq 0 ]; then
            echo "exists=true" >> "$GITHUB_OUTPUT"
          elif [ "$status" -eq 2 ]; then
            echo "exists=false" >> "$GITHUB_OUTPUT"
          else
            echo "git ls-remote failed with status $status" >&2
            exit "$status"
          fi

      - name: Prep dev branch for next release
        if: steps.tag-check.outputs.exists == 'false' && steps.dev-branch.outputs.exists == 'true'
        run: |
          CURRENT_VERSION=\${{ steps.package-version.outputs.version }}
          MAJOR=$(echo "$CURRENT_VERSION" | cut -d. -f1)
          MINOR=$(echo "$CURRENT_VERSION" | cut -d. -f2)
          NEW_MINOR=$((MINOR + 1))
          NEW_VERSION="$MAJOR.$NEW_MINOR.0"
          git fetch origin dev
          git checkout dev
          npm version "$NEW_VERSION" --no-git-tag-version
          cd client && npm version "$NEW_VERSION" --no-git-tag-version && cd ..
          cd server && npm version "$NEW_VERSION" --no-git-tag-version && cd ..
          git add package.json client/package.json server/package.json
          for lockfile in client/package-lock.json server/package-lock.json; do
            if [ -f "$lockfile" ]; then git add "$lockfile"; fi
          done
          git commit -m "build: prep v$NEW_VERSION for next release [skip ci]"
          git push origin dev
`);

  addStep('Create GitHub Actions', 'done');

  // === AGENTS.md (+ the Claude Code bridge) ===
  await writeAgentInstructions(repoPath, `# AGENTS.md

This file provides guidance to AI coding agents working with code in this repository.

## Commands

\`\`\`bash
# Install all dependencies
npm run install:all

# Development (both server and client)
npm run dev

# Run tests
cd server && npm test

# Production
pm2 start ecosystem.config.cjs
\`\`\`

## Architecture

${name} is a monorepo with Express.js server (port ${apiPort || 3001}) and React/Vite client (port ${uiPort || 3000}). PM2 manages app lifecycles.

### Server (\`server/\`)
- **index.js**: Express server with Socket.IO and AI toolkit integration

### Client (\`client/src/\`)
- **App.jsx**: Main component with routing and collapsible nav
- **main.jsx**: React entry point

### AI Provider Integration

This project includes \`portos-ai-toolkit\` for AI provider management. The server exposes:
- \`GET/POST /api/providers\` - Manage AI providers (CLI or API-based)
- \`GET/POST /api/runs\` - Execute and track AI runs
- \`GET/POST /api/prompts\` - Manage prompt templates

Provider data is stored in \`./data/providers.json\`.

## Code Conventions

- **No try/catch** - errors bubble to centralized middleware
- **Functional programming** - no classes, use hooks in React
- **Single-line logging** - use emoji prefixes

## Git Workflow

- **dev**: Active development (auto-bumps patch on CI pass)
- **main**: Production releases only
`);

  // === README.md ===
  await writeFile(join(repoPath, 'README.md'), `# ${name}

Built with PortOS Stack.

## Quick Start

Requires Node.js ${versions.nodeMajor}+ (\`${versions.nodeEngine}\`).

\`\`\`bash
npm run install:all
npm run dev
\`\`\`

## Architecture

- **Client**: React + Vite + Tailwind (port ${uiPort || 3000})
- **Server**: Express + Socket.IO (port ${apiPort || 3001})
- **AI**: portos-ai-toolkit for provider management
- **PM2**: Process management
- **CI/CD**: GitHub Actions

## API Endpoints

- \`GET /api/health\` - Health check
- \`GET/POST /api/providers\` - AI provider management
- \`GET/POST /api/runs\` - AI execution runs
- \`GET/POST /api/prompts\` - Prompt templates

## Scripts

| Command | Description |
|---------|-------------|
| \`npm run dev\` | Start both client and server |
| \`npm run build\` | Build client for production |
| \`npm test\` | Run server tests |
`);

  addStep('Create documentation', 'done');
}

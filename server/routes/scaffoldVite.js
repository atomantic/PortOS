import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureDir, ensureDirs, PATHS } from '../lib/fileUtils.js';
import { CORS_SNIPPET, buildDevRunnerSnippet } from '../lib/scaffoldSnippets.js';

// Generated apps use Vite's official React plugin; PortOS's own client uses
// client/vite.react.js. 6.x declares a vite ^8 peer range, and
// scaffoldVite.test.js fails when client/package.json moves to another Vite
// major, so both ranges change together.
const REACT_PLUGIN_RANGE = '^6.3.0';

// The template is owned here so scaffolding never downloads and runs an unpinned generator.
export async function scaffoldVite({ repoPath, dirName, template, uiPort, apiPort, addStep }) {
  const withExpress = template === 'vite-express';
  // Generated apps start on the React and Vite versions PortOS itself pins and reviews.
  const client = JSON.parse(await readFile(join(PATHS.root, 'client', 'package.json'), 'utf-8'));
  const caret = (deps, name) => `^${deps[name]}`;

  const pkg = {
    name: dirName,
    private: true,
    version: '0.0.0',
    type: 'module',
    scripts: {
      dev: 'vite',
      build: 'vite build',
      preview: 'vite preview',
      ...(withExpress && { server: 'node server/index.js', 'dev:all': 'node scripts/dev.js' })
    },
    dependencies: {
      react: caret(client.dependencies, 'react'),
      'react-dom': caret(client.dependencies, 'react-dom'),
      ...(withExpress && { express: '^4.21.2' })
    },
    devDependencies: {
      '@vitejs/plugin-react': REACT_PLUGIN_RANGE,
      vite: caret(client.devDependencies, 'vite')
    }
  };

  const srcDir = join(repoPath, 'src');
  await ensureDir(srcDir);
  await atomicWrite(join(repoPath, 'package.json'), pkg);
  await writeFile(join(repoPath, '.gitignore'), 'node_modules\n.env\ndist\n');

  // PM2 only exports VITE_PORT, which Vite ignores, so the config carries the allocated port.
  await writeFile(join(repoPath, 'vite.config.js'), `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: ${uiPort}
  }
});
`);

  await writeFile(join(repoPath, 'index.html'), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${dirName}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
`);

  await writeFile(join(srcDir, 'main.jsx'), `import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>
);
`);

  await writeFile(join(srcDir, 'App.jsx'), `export default function App() {
  return (
    <main>
      <h1>${dirName}</h1>
      <p>Edit <code>src/App.jsx</code> to get started.</p>
    </main>
  );
}
`);

  await writeFile(join(srcDir, 'index.css'), `:root {
  font-family: system-ui, sans-serif;
  color-scheme: light dark;
}

body {
  margin: 0;
}

main {
  max-width: 40rem;
  margin: 0 auto;
  padding: 2rem 1rem;
}
`);

  addStep('Create Vite project', 'done');

  if (withExpress) {
    await ensureDirs([join(repoPath, 'server'), join(repoPath, 'scripts')]);

    await writeFile(join(repoPath, 'server', 'index.js'), `import express from 'express';

const app = express();
const PORT = process.env.PORT || ${apiPort || 3001};

${CORS_SNIPPET}
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(\`Server running on port \${PORT}\`);
});
`);

    await writeFile(join(repoPath, 'scripts', 'dev.js'), buildDevRunnerSnippet(['dev', 'server']));

    addStep('Add Express server', 'done');
  }
}

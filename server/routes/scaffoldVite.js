import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, ensureDir, ensureDirs } from '../lib/fileUtils.js';
import { CORS_SNIPPET, buildDevRunnerSnippet, buildServeUiSnippet, readScaffoldVersions } from '../lib/scaffoldSnippets.js';

// The template is owned here so scaffolding never downloads and runs an unpinned generator.
export async function scaffoldVite({ repoPath, dirName, template, addStep }) {
  const withExpress = template === 'vite-express';
  // Generated apps start on the React and Vite versions PortOS itself pins and reviews.
  const versions = await readScaffoldVersions();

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
      react: versions.react,
      'react-dom': versions.reactDom,
      ...(withExpress && { express: versions.express })
    },
    devDependencies: {
      '@vitejs/plugin-react': versions.reactPlugin,
      vite: versions.vite
    }
  };

  const srcDir = join(repoPath, 'src');
  await ensureDir(srcDir);
  await atomicWrite(join(repoPath, 'package.json'), pkg);
  await writeFile(join(repoPath, '.gitignore'), 'node_modules\n.env\ndist\n');

  await writeFile(join(repoPath, 'vite.config.js'), `import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import ecosystem from './ecosystem.config.cjs';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: Number(process.env.VITE_PORT) || ecosystem.PORTS.UI,
    strictPort: true,
    allowedHosts: ['.ts.net']${withExpress ? `,
    proxy: {
      '/api': {
        target: \`http://127.0.0.1:\${process.env.PORT || ecosystem.PORTS.API}\`,
        changeOrigin: true
      }
    }` : ''}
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
import { extname, join } from 'node:path';
import ecosystem from '../ecosystem.config.cjs';

const app = express();
const PORT = process.env.PORT || ecosystem.PORTS.API;

${CORS_SNIPPET}
app.use(express.json());

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' });
});

${buildServeUiSnippet('dist')}

app.listen(PORT, '0.0.0.0', () => {
  console.log(\`Server running on port \${PORT}\`);
});
`);

    await writeFile(join(repoPath, 'scripts', 'dev.js'), buildDevRunnerSnippet(['dev', 'server']));

    addStep('Add Express server', 'done');
  }
}

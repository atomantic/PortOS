import { describe, expect, it } from 'vitest';
import { inspectPrivateEcosystem, nodeSupportsPrivateHost, viteSupportsPrivateHost, privateLauncher } from './appPrivateLaunch.js';

describe('non-executing launch compatibility inspection', () => {
  it('accepts literal single process config only with no conflicting HOST setting', () => {
    expect(inspectPrivateEcosystem("module.exports = { apps: [{ name: 'example', script: 'server.js', env: { PORT: 5701 } }] };")).toEqual({
      name: 'example', script: 'server.js', cwd: '.', args: [], port: 5701,
    });
    expect(inspectPrivateEcosystem("module.exports = { apps: [{ name: 'example', script: 'server.js', env: { HOST: '0.0.0.0' } }] };")).toBeNull();
    expect(inspectPrivateEcosystem("module.exports = require('./dynamic.cjs')")).toBeNull();
  });
  it('accepts a simple npm launcher without scripts or shell interpretation', () => {
    expect(privateLauncher('npm', ['run', 'dev'], { scripts: { dev: 'node serve.js' } })).toEqual({ kind: 'node', file: 'serve.js' });
    expect(privateLauncher('npm', ['run', 'dev'], { scripts: { dev: 'node serve.js', predev: 'other' } })).toBeNull();
    expect(privateLauncher('npm', ['run', 'dev'], { scripts: { dev: 'node serve.js && other' } })).toBeNull();
  });
  it('requires selected host and port together', () => {
    const source = "import http from 'node:http'; const HOST = process.env.HOST || '127.0.0.1'; const PORT = Number(process.env.PORT) || 3000; http.createServer(() => {}).listen(PORT, HOST);";
    expect(nodeSupportsPrivateHost(source, 5701, 5701)).toBe(true);
    expect(nodeSupportsPrivateHost(source, 5701, 5702)).toBe(false);
    expect(nodeSupportsPrivateHost(source.replace('HOST);', "'0.0.0.0');"), 5701, 5701)).toBe(false);
  });
  it('holds dynamic, proxying, wildcard, or drifting-port Vite configurations', () => {
    const config = "export default { server: { host: process.env.HOST || '127.0.0.1', port: 5701, strictPort: true } };";
    expect(viteSupportsPrivateHost(config, false, null, 5701)).toBe(true);
    expect(viteSupportsPrivateHost(config.replace('strictPort: true', 'strictPort: false'), false, null, 5701)).toBe(false);
    expect(viteSupportsPrivateHost(config.replace('strictPort: true', 'strictPort: true, allowedHosts: true'), false, null, 5701)).toBe(false);
    expect(viteSupportsPrivateHost(config.replace('strictPort: true', 'strictPort: true, proxy: {}'), false, null, 5701)).toBe(false);
  });
});

it('rejects lexical shadowing and Vite plugins whose behavior can change the listener', () => {
  const source = "import http from 'node:http'; const HOST = process.env.HOST || '127.0.0.1'; function launch(HOST) { http.createServer(() => {}).listen(5701, HOST); } launch('0.0.0.0');";
  expect(nodeSupportsPrivateHost(source, null, 5701)).toBe(false);
  expect(viteSupportsPrivateHost("export default { plugins: [plugin()], server: { host: process.env.HOST || '127.0.0.1', port: 5701, strictPort: true } };", false, null, 5701)).toBe(false);
});

// `boot-env` is exercised as a subprocess: it never starts PM2, so no daemon is touched.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bootService, ensureBootEnv, getBootPrivacyStatus } from './lib/pm2BootService.js';
import { PM2_DIR } from './lib/pm2Resolve.js';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'pm2-cli.js');
const template = (name) => readFileSync(join(PM2_DIR, 'lib', 'templates', 'init-scripts', `${name}.tpl`), 'utf8');

let home;
let plist;

const bootEnv = (processHome = home, ...args) => spawnSync(process.execPath, [CLI, 'boot-env', 'launchd', '-u', 'example', ...args], {
  env: { ...process.env, HOME: processHome }, encoding: 'utf8',
});

describe('pm2-cli boot service env', () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'portos-pm2-boot-'));
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    plist = join(home, 'Library', 'LaunchAgents', 'pm2.example.plist');
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it('adds both variables to pm2’s writable LaunchAgent, once', () => {
    writeFileSync(plist, template('launchd'));
    const status = () => getBootPrivacyStatus(['launchd', '-u', 'example', '--hp', home], { env: { HOME: home } });
    expect(status()).toMatchObject({ state: 'attention', repairable: true });
    expect(readFileSync(plist, 'utf8')).toBe(template('launchd'));
    expect(bootEnv().status).toBe(0);
    expect(status()).toMatchObject({ state: 'current' });
    const written = readFileSync(plist, 'utf8');
    expect(written).toMatch(/<key>EnvironmentVariables<\/key>\s*<dict>\s*<key>PM2_DISABLE_VERSION_CHECK<\/key><string>true<\/string><key>PM2_DISCRETE_MODE<\/key><string>true<\/string>\s*<key>PATH<\/key>/);
    expect(bootEnv().status).toBe(0);
    expect(readFileSync(plist, 'utf8')).toBe(written);
  });

  it('finds the target user’s agent through --hp when sudo changed HOME', () => {
    writeFileSync(plist, template('launchd'));
    expect(bootEnv(join(home, 'root'), '--hp', home).status).toBe(0);
    expect(readFileSync(plist, 'utf8')).toContain('<key>PM2_DISABLE_VERSION_CHECK</key>');
  });

  it('prints the exact edit when there is no service file yet', () => {
    const run = bootEnv();
    expect(run.status).toBe(1);
    expect(run.stdout).toContain(plist);
    expect(run.stdout).toContain('<key>PM2_DISABLE_VERSION_CHECK</key><string>true</string><key>PM2_DISCRETE_MODE</key><string>true</string>');
  });

  // Windows and root ignore the read-only bit this relies on.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('leaves a protected service file alone and prints the edit', () => {
    writeFileSync(plist, template('launchd'));
    chmodSync(plist, 0o444);
    expect(getBootPrivacyStatus(['launchd', '-u', 'example', '--hp', home], { env: { HOME: home } })).toMatchObject({
      state: 'attention', repairable: false, instructions: expect.stringContaining(plist),
    });
    const run = bootEnv();
    expect(run.status).toBe(1);
    expect(run.stdout).toContain('inside the <dict>');
    expect(readFileSync(plist, 'utf8')).toBe(template('launchd'));
  });

  it('adds only the missing variable to pm2’s systemd unit and keeps the user’s value', () => {
    const unit = join(home, 'pm2.service');
    writeFileSync(unit, template('systemd').replace('[Service]', '[Service]\nEnvironment=PM2_DISCRETE_MODE=custom'));
    const options = { env: { USER: 'example' }, platform: 'linux', unitDir: home };
    const result = ensureBootEnv(['systemd', '--service-name', 'pm2'], options);
    expect(result.ok).toBe(true);
    expect(result.message).toContain('systemctl daemon-reload');
    const written = readFileSync(unit, 'utf8');
    expect(written).toContain('[Service]\nEnvironment=PM2_DISABLE_VERSION_CHECK=true\nEnvironment=PM2_DISCRETE_MODE=custom');
    expect(written.match(/PM2_DISCRETE_MODE/g)).toHaveLength(1);
  });

  it('names the service file by pm2’s rules', () => {
    const env = { USER: 'example', HOME: '/home/example' };
    expect(bootService([], { env, platform: 'linux' }).file).toBe(join('/etc/systemd/system', 'pm2-example.service'));
    expect(bootService(['ubuntu', '-u', 'other', '--hp', '/home/other'], { env, platform: 'linux' }).file)
      .toBe(join('/etc/systemd/system', 'pm2-other.service'));
    expect(bootService([], { env, platform: 'win32' })).toBeNull();
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { pinPlatform } from '../../lib/testHelper.js';

// run() reaches the helper only after the feature flag, a helper binary, and
// a readable audio-device list all pass. Those are live-install facts, so the
// helper-result cases below substitute them and leave every other test on the
// real implementations.
const helperRun = vi.hoisted(() => ({
  voiceHome: null,
  facetimeEnabled: null,
  spawnImpl: null,
}));

vi.mock('./config.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, voiceHome: () => helperRun.voiceHome || actual.voiceHome() };
});

vi.mock('../instanceFeatures.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isInstanceFeatureEnabled: (...args) => (
      helperRun.facetimeEnabled === null
        ? actual.isInstanceFeatureEnabled(...args)
        : Promise.resolve(helperRun.facetimeEnabled)
    ),
  };
});

vi.mock('../../lib/bufferedSpawn.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    bufferedSpawn: (cmd, args, opts) => (
      helperRun.spawnImpl ? helperRun.spawnImpl(cmd, args, opts) : actual.bufferedSpawn(cmd, args, opts)
    ),
  };
});

import { CALL_AUDIO_DEVICE_RATE, FACETIME_COMMANDS, blockingSetupFailure, checkAudioDevice, checkLocalSetup, checkSetup, facetimeControlResultSchema, run } from './facetimeBridge.js';

const device = (overrides = {}) => ({
  name: 'BlackHole 16ch',
  sampleRate: CALL_AUDIO_DEVICE_RATE,
  inputChannels: 16,
  outputChannels: 16,
  ...overrides,
});

describe('FaceTime Audio control protocol', () => {
  // swiftc compiles are runner-budgeted, not product behavior: a cold/contended
  // full-suite worker can take >10s on the default testTimeout, so these
  // compile tests carry their own budget (same reasoning as vitest.config.js).
  it.runIf(process.platform === 'darwin')('compiles the native helper and preserves its strict JSON boundary', () => {
    const sourceDir = join(import.meta.dirname, '..', '..', 'native', 'facetime-ax');
    const tempDir = mkdtempSync(join(process.env.PORTOS_TEST_TMPDIR || tmpdir(), 'portos-facetime-ax-'));
    const helper = join(tempDir, 'facetime-ax');
    const runner = join(tempDir, 'main.swift');
    try {
      // Stop at the authorization boundary regardless of the Mac's AX grants.
      const source = readFileSync(join(sourceDir, 'main.swift'), 'utf8');
      writeFileSync(runner, `${source}\nfunc AXIsProcessTrusted() -> Bool { false }\n`);
      const compiled = spawnSync('swiftc', ['-warnings-as-errors', join(sourceDir, 'identityMatcher.swift'), runner, '-o', helper], { encoding: 'utf8' });
      expect(compiled.status, compiled.stderr).toBe(0);

      const target = { handle: '+15551234567', identity: 'Example Caller' };
      for (const command of FACETIME_COMMANDS) {
        const result = spawnSync(helper, [command], { encoding: 'utf8', input: JSON.stringify(target) });
        expect(result.status, result.stderr).toBe(1);
        expect(facetimeControlResultSchema.parse(JSON.parse(result.stdout)))
          .toMatchObject({ ok: false, command, authorized: false, errorCode: 'accessibility-denied' });
      }

      for (const [args, input] of [
        [['probe'], ''],
        [['probe'], '{'],
        [['probe'], JSON.stringify({ handle: target.handle })],
        [['probe'], JSON.stringify({ ...target, identity: 123 })],
        [['probe', target.handle, target.identity], JSON.stringify(target)],
      ]) {
        const result = spawnSync(helper, args, { encoding: 'utf8', input });
        expect(result.status, result.stderr).toBe(2);
        expect(facetimeControlResultSchema.parse(JSON.parse(result.stdout)))
          .toMatchObject({ ok: false, command: 'probe', errorCode: 'invalid-arguments' });
        expect(result.stdout).not.toContain(target.handle);
        expect(result.stdout).not.toContain(target.identity);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it.runIf(process.platform === 'darwin')('matches only the configured semantic identity', () => {
    const sourceDir = join(import.meta.dirname, '..', '..', 'native', 'facetime-ax');
    const tempDir = mkdtempSync(join(process.env.PORTOS_TEST_TMPDIR || tmpdir(), 'portos-facetime-identity-'));
    const runner = join(tempDir, 'main.swift');
    const binary = join(tempDir, 'identity-test');
    try {
      writeFileSync(runner, `import Foundation
let matcher = IdentityMatcher(handle: "+15551234567", identity: "Example Caller")
guard matcher.matches(["Incoming call from Example Caller"]) else { exit(1) }
guard matcher.matches(["Incoming call from +1 (555) 123-4567"]) else { exit(2) }
guard !matcher.matches(["Incoming call from Example Callers"]) else { exit(3) }
guard !matcher.matches(["Incoming call from +44 1555 123 4567"]) else { exit(4) }

let email = IdentityMatcher(handle: "alex@example.com", identity: "Alex Doe")
let first = IdentityMatcher(handle: "alex@example.com", identity: "Alex")
let phone = IdentityMatcher(handle: "+15550100123", identity: "Alex Doe")
let accepted: [(IdentityMatcher, String)] = [
  (email, "alex@example.com"), (email, "Incoming call from ALEX@example.com."),
  (email, "Alex D <alex@example.com>"), (email, "Alex Doe"),
  (email, "\\u{2068}Alex Doe\\u{2069}"), (email, "FaceTime Audio\\nAlex Doe"),
  (phone, "+15550100123"), (phone, "+1 (555) 010-0123"), (phone, "1.555.010.0123"),
  (phone, "\\u{202A}+1\\u{00A0}555\\u{2011}010\\u{2011}0123\\u{202C}"),
]
let refused: [(IdentityMatcher, String)] = [
  (email, "x.alex@example.com"), (email, "alex@example.com.attacker.test"),
  (email, "alex@example.com@attacker.test"), (email, "álex@example.com"),
  (email, "Maybe: Alex Doe"), (email, "Maybe: alex@example.com"),
  (email, "Alex Doe-Smith"), (first, "Alex Smith"), (email, "sam@example.com"),
  (phone, "15550100123@attacker.test"), (phone, "a.15550100123"),
  (phone, "Maybe: +15550100123"), (phone, "+1 555 010 01234"),
]
for (matcher, text) in accepted where !matcher.matches([text]) { print("refused: \\(text)"); exit(5) }
for (matcher, text) in refused where matcher.matches([text]) { print("accepted: \\(text)"); exit(6) }
`);
      const compiled = spawnSync('swiftc', ['-warnings-as-errors', join(sourceDir, 'identityMatcher.swift'), runner, '-o', binary], { encoding: 'utf8' });
      expect(compiled.status, compiled.stderr).toBe(0);
      const result = spawnSync(binary, [], { encoding: 'utf8' });
      expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it.runIf(process.platform === 'darwin')('reports unconfirmed native actions as failures and preserves observed states', () => {
    const sourceDir = join(import.meta.dirname, '..', '..', 'native', 'facetime-ax');
    const tempDir = mkdtempSync(join(process.env.PORTOS_TEST_TMPDIR || tmpdir(), 'portos-facetime-confirmation-'));
    const runner = join(tempDir, 'main.swift');
    const binary = join(tempDir, 'confirmation-test');
    try {
      // Exercise the native serialization/exit boundary without reading AX
      // surfaces, pressing controls, or waiting on a real call.
      const source = readFileSync(join(sourceDir, 'main.swift'), 'utf8');
      const declarations = source.slice(0, source.indexOf('let arguments = CommandLine.arguments'));
      writeFileSync(runner, `${declarations}
let state = CommandLine.arguments[2] == "unconfirmed"
  ? waitForState([], matcher: IdentityMatcher(handle: "+15551234567", identity: "Example Caller"), timeout: 0)
  : State(rawValue: CommandLine.arguments[2])
completeAction(command: CommandLine.arguments[1], confirmedState: state, action: "test-action", message: "confirmed")
`);
      const compiled = spawnSync('swiftc', ['-warnings-as-errors', join(sourceDir, 'identityMatcher.swift'), runner, '-o', binary], { encoding: 'utf8' });
      expect(compiled.status, compiled.stderr).toBe(0);
      for (const [command, state] of [['answer', 'unconfirmed'], ['hangup', 'unconfirmed'], ['answer', 'connected'], ['hangup', 'ended'], ['hangup', 'idle']]) {
        const result = spawnSync(binary, [command, state], { encoding: 'utf8' });
        const confirmed = state !== 'unconfirmed';
        expect(result.status, result.stderr).toBe(confirmed ? 0 : 1);
        const parsed = facetimeControlResultSchema.parse(JSON.parse(result.stdout));
        expect(parsed).toMatchObject({
          ok: confirmed, command, state: confirmed ? state : 'unknown',
          action: 'test-action', errorCode: confirmed ? null : 'state-unconfirmed',
        });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it.runIf(process.platform === 'darwin')('keeps unreadable AX snapshots unknown instead of confirming a disconnect', () => {
    const sourceDir = join(import.meta.dirname, '..', '..', 'native', 'facetime-ax');
    const tempDir = mkdtempSync(join(process.env.PORTOS_TEST_TMPDIR || tmpdir(), 'portos-facetime-snapshot-'));
    const runner = join(tempDir, 'main.swift');
    const binary = join(tempDir, 'snapshot-test');
    try {
      // Run the native state/JSON boundary with synthetic AppKit/AX responses.
      // No live app state is read and no controls are pressed.
      const source = readFileSync(join(sourceDir, 'main.swift'), 'utf8');
      const declarations = source.slice(0, source.indexOf('let arguments = CommandLine.arguments'));
      writeFileSync(runner, `${declarations}

// These local symbols shadow AppKit/AX entrypoints so no live AX reads occur.
struct NSRunningApplication {
  let processIdentifier: pid_t
  var bundleIdentifier: String? = "com.apple.FaceTime"
  let localizedName: String? = nil
  var executableURL: URL? = nil
  static func runningApplications(withBundleIdentifier bundle: String) -> [NSRunningApplication] {
    !incoming && bundle == "com.apple.FaceTime" ? [NSRunningApplication(processIdentifier: 100)] : []
  }
}
struct NSWorkspace {
  static let shared = NSWorkspace()
  var runningApplications: [NSRunningApplication] {
    incoming ? [NSRunningApplication(processIdentifier: 100, bundleIdentifier: "com.apple.notificationcenterui")] : []
  }
}
let scenario = CommandLine.arguments[1]
// "<layout> <caller line> [<group title>]" presents Notification Center.
// incoming: one banner. split: the name and Answer on two banners under one
// group. collapsed: a stack. unbounded: a group with no banner subrole.
var incoming: Bool { ["incoming", "split", "collapsed", "unbounded"].contains(CommandLine.arguments[1]) }
func AXUIElementCopyAttributeNames(_ element: AXUIElement, _ names: UnsafeMutablePointer<CFArray?>) -> AXError {
  names.pointee = [] as CFArray
  return .success
}
func AXUIElementCopyActionNames(_ element: AXUIElement, _ names: UnsafeMutablePointer<CFArray?>) -> AXError {
  if scenario == "actions-error" { return .cannotComplete }
  names.pointee = [kAXPressAction] as CFArray
  return .success
}
func AXUIElementCopyAttributeValue(_ element: AXUIElement, _ attr: CFString, _ output: UnsafeMutablePointer<CFTypeRef?>) -> AXError {
  var pid: pid_t = 0
  guard AXUIElementGetPid(element, &pid) == .success else { return .illegalArgument }
  let name = attr as String
  if name == kAXChildrenAttribute as String {
    if pid == 100 { output.pointee = [AXUIElementCreateApplication(101)] as CFArray; return .success }
    if pid == 101 {
      if scenario == "children-error" { return .cannotComplete }
      if scenario == "children-malformed" { output.pointee = ["wrong"] as CFArray; return .success }
      if scenario == "children-not-array" { output.pointee = "wrong" as CFString; return .success }
      let ids: [pid_t] = scenario == "split" ? [104, 105] : [102, 103]
      output.pointee = ids.map { AXUIElementCreateApplication($0) } as CFArray
      return .success
    }
    if pid == 104 || pid == 105 {
      output.pointee = [AXUIElementCreateApplication(pid - 2)] as CFArray
      return .success
    }
    return scenario == "leaf-no-value" ? .noValue : .attributeUnsupported
  }
  if name == kAXRoleAttribute as String {
    if scenario == "role-error" && pid == 102 { return .cannotComplete }
    if scenario == "role-missing" && pid == 102 { return .noValue }
    let roles: [pid_t: String] = [104: kAXGroupRole as String, 105: kAXGroupRole as String, 100: kAXApplicationRole as String, 101: kAXGroupRole as String, 102: kAXStaticTextRole as String, 103: kAXButtonRole as String]
    output.pointee = roles[pid]! as CFString
    return .success
  }
  if name == kAXSubroleAttribute as String {
    let bannerNode = pid == 104 || pid == 105 || (pid == 101 && scenario == "incoming")
    if bannerNode { output.pointee = "AXNotificationCenterBanner" as CFString; return .success }
    if pid == 101 && scenario == "collapsed" { output.pointee = "AXNotificationCenterAlertStack" as CFString; return .success }
    return .noValue
  }
  if name == kAXTitleAttribute as String && pid == 101 && CommandLine.arguments.count > 3 { output.pointee = CommandLine.arguments[3] as CFString; return .success }
  if name == kAXTitleAttribute as String && pid == 102 { output.pointee = (incoming ? CommandLine.arguments[2] : "Example Caller") as CFString; return .success }
  if name == kAXTitleAttribute as String && pid == 103 { output.pointee = (incoming ? "Answer" : "Hang up") as CFString; return .success }
  return .noValue
}
let matcher = IdentityMatcher(handle: incoming ? "alex@example.com" : "+15551234567", identity: "Example Caller")
let observed = probe(matcher: matcher)
emit(Result(ok: true, command: "probe", state: observed, authorized: true, action: "probe", message: "synthetic", errorCode: nil))
`);
      const compiled = spawnSync('swiftc', ['-warnings-as-errors', join(sourceDir, 'identityMatcher.swift'), runner, '-o', binary], { encoding: 'utf8' });
      expect(compiled.status, compiled.stderr).toBe(0);
      for (const [args, state] of [
        [['incoming', 'alex@example.com'], 'dialing'],
        [['incoming', 'Example Caller'], 'dialing'],
        [['incoming', 'x.alex@example.com'], 'idle'],
        [['incoming', 'alex@example.com.attacker.test'], 'idle'],
        [['incoming', 'Example Caller-Smith'], 'idle'],
        [['incoming', 'Example Caller', 'Maybe: Example Caller'], 'idle'],
        [['split', 'alex@example.com'], 'idle'],
        [['collapsed', 'alex@example.com'], 'idle'],
        [['unbounded', 'alex@example.com'], 'idle'],
      ]) {
        const result = spawnSync(binary, args, { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout), args.join(' | ')).toMatchObject({ ok: true, state });
      }
      for (const [scenario, state] of [
        ['connected', 'connected'], ['leaf-no-value', 'connected'],
        ['children-error', 'unknown'], ['children-malformed', 'unknown'],
        ['children-not-array', 'unknown'], ['actions-error', 'unknown'],
        ['role-error', 'unknown'], ['role-missing', 'unknown'],
      ]) {
        const result = spawnSync(binary, [scenario], { encoding: 'utf8' });
        expect(result.status, `${scenario}: ${result.stderr}`).toBe(0);
        expect(facetimeControlResultSchema.parse(JSON.parse(result.stdout)), scenario)
          .toMatchObject({ ok: true, command: 'probe', state });
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 60_000);

  it('accepts only the strict helper result contract', () => {
    const result = facetimeControlResultSchema.safeParse({
      ok: true, command: 'probe', state: 'idle', authorized: true,
      action: 'probe', message: 'ready', errorCode: null,
    });
    expect(result.success).toBe(true);
    expect(facetimeControlResultSchema.safeParse({ ...result.data, identity: 'private@example.com' }).success).toBe(false);
  });

  it('reports an unset identity without exposing an identity value', async () => {
    const setup = await checkSetup({ facetime: { targetHandle: '', targetName: '' } });
    expect(setup.identity.ok).toBe('missing');
    expect(JSON.stringify(setup)).not.toContain('targetHandle');
  });

  it('feature detection never spawns the audio-device probe', async () => {
    const spawned = [];
    helperRun.spawnImpl = async (cmd) => {
      spawned.push(cmd);
      return { success: true, code: 0, signal: null, stdout: '{}', stderr: '', timedOut: false };
    };
    const restorePlatform = pinPlatform('darwin');
    try {
      const { detectFeatureConfiguration } = await import('../instanceFeatures.js');
      await detectFeatureConfiguration();
      expect(spawned).not.toContain('system_profiler');
    } finally {
      helperRun.spawnImpl = null;
      restorePlatform();
    }
  });

  it('checkLocalSetup returns the helper and identity facts that checkSetup composes', async () => {
    const config = { facetime: { targetHandle: '', targetName: '' } };
    const local = await checkLocalSetup(config);
    const full = await checkSetup(config);
    expect(Object.keys(local).sort()).toEqual(['helper', 'identity']);
    expect(full).toMatchObject(local);
    expect(Object.keys(full).sort()).toEqual(['accessibility', 'blackHole16ch', 'blackHole2ch', 'helper', 'identity', 'platform']);
  });

  describe('BlackHole device check', () => {
    it('passes a device present at the right rate and channel count', () => {
      expect(checkAudioDevice([device()], 'BlackHole 16ch', 16).ok).toBe('ok');
      // The label is what the user sees in Audio MIDI Setup, so casing and
      // stray whitespace must not decide whether the call can run.
      expect(checkAudioDevice([device({ name: '  blackhole 16CH ' })], 'BlackHole 16ch', 16).ok).toBe('ok');
    });

    it('distinguishes could-not-read from not-installed', () => {
      // A failed probe must never send the user to reinstall a device that is
      // already there, so the two answers carry different remedies.
      const unreadable = checkAudioDevice(null, 'BlackHole 2ch', 2);
      const absent = checkAudioDevice([], 'BlackHole 2ch', 2);

      expect(unreadable.ok).toBe('missing');
      expect(unreadable.message).toMatch(/Could not read/);
      expect(absent.message).toMatch(/Install call audio/);
    });

    it('names the actual misconfiguration rather than failing generically', () => {
      expect(checkAudioDevice([device({ sampleRate: 44_100 })], 'BlackHole 16ch', 16).message)
        .toMatch(/48000 Hz.*currently 44100 Hz/);
      // The 2ch driver answering to the 16ch label is the common mistake.
      expect(checkAudioDevice([device({ inputChannels: 2, outputChannels: 2 })], 'BlackHole 16ch', 16).message)
        .toMatch(/fewer than 16 channels/);
    });

    it('reads either direction, since a virtual device may report only one', () => {
      expect(checkAudioDevice([device({ inputChannels: 0 })], 'BlackHole 16ch', 16).ok).toBe('ok');
      expect(checkAudioDevice([device({ outputChannels: 0 })], 'BlackHole 16ch', 16).ok).toBe('ok');
    });
  });

  it('refuses to run when identity is not configured', async () => {
    const { run } = await import('./facetimeBridge.js');
    await expect(run('probe', { facetime: { targetHandle: '', targetName: '' } }))
      .rejects.toThrow();
  });

  it('leaves Accessibility enforcement to the explicitly invoked helper', () => {
    expect(blockingSetupFailure({
      helper: { ok: 'ok' },
      identity: { ok: 'ok' },
      accessibility: { ok: 'missing' },
    })).toBeNull();
    expect(blockingSetupFailure({
      helper: { ok: 'missing' },
      accessibility: { ok: 'missing' },
    })).toBe('helper');
  });

  describe('answer command (phase 4 — inbound)', () => {
    it('is one of the commands the strict helper contract accepts', () => {
      expect(FACETIME_COMMANDS).toContain('answer');
    });

    it('accepts the same strict result contract answer/hangup share with probe/call', () => {
      const result = facetimeControlResultSchema.safeParse({
        ok: true, command: 'answer', state: 'connected', authorized: true,
        action: 'press-notification-action', message: 'Answered the incoming call', errorCode: null,
      });
      expect(result.success).toBe(true);
    });

    it('rejects an answer result naming a caller — the contract has no field for one', () => {
      // The whole point of the fail-closed helper boundary: there is no way
      // to report who called, so a leak would have to smuggle it through an
      // existing field, and the schema being `.strict()` with a fixed field
      // set means nothing extra fits.
      const result = facetimeControlResultSchema.safeParse({
        ok: true, command: 'answer', state: 'connected', authorized: true,
        action: 'press-notification-action', message: 'Answered the incoming call', errorCode: null,
        callerIdentity: 'private@example.com',
      });
      expect(result.success).toBe(false);
    });

    it('is exposed and, like every other command, refuses to run when identity is not configured', async () => {
      const { answer, run } = await import('./facetimeBridge.js');
      expect(typeof answer).toBe('function');
      await expect(run('answer', { facetime: { targetHandle: '', targetName: '' } }))
        .rejects.toThrow();
    });
  });

  describe('helper stdout', () => {
    const readyConfig = {
      facetime: { targetHandle: '+15551234567', targetName: 'Example Caller' },
    };
    const audioProbe = JSON.stringify({
      SPAudioDataType: [{
        _items: [
          { _name: 'BlackHole 2ch', coreaudio_device_srate: '48000', coreaudio_device_input: '2', coreaudio_device_output: '2' },
          { _name: 'BlackHole 16ch', coreaudio_device_srate: '48000', coreaudio_device_input: '16', coreaudio_device_output: '16' },
        ],
      }],
    });
    const validResult = {
      ok: true, command: 'probe', state: 'idle', authorized: true,
      action: 'probe', message: 'ready', errorCode: null,
    };

    async function withReadyHelper(helperResult, body, helperName = 'facetime-ax-v4') {
      const tempDir = mkdtempSync(join(process.env.PORTOS_TEST_TMPDIR || tmpdir(), 'portos-facetime-run-'));
      const helperPath = join(tempDir, helperName);
      writeFileSync(helperPath, '');
      helperRun.voiceHome = tempDir;
      helperRun.facetimeEnabled = true;
      const spawn = vi.fn(async (cmd) => (
        cmd === 'system_profiler'
          ? { success: true, code: 0, signal: null, stdout: audioProbe, stderr: '', timedOut: false }
          : helperResult
      ));
      helperRun.spawnImpl = spawn;
      // FaceTime setup refuses every non-macOS host before it reads helper
      // stdout. Pin darwin so the 502 contract is what this test actually hits.
      const restorePlatform = pinPlatform('darwin');
      try {
        return await body(spawn, helperPath);
      } finally {
        helperRun.voiceHome = null;
        helperRun.facetimeEnabled = null;
        helperRun.spawnImpl = null;
        restorePlatform();
        rmSync(tempDir, { recursive: true, force: true });
      }
    }

    it.each(FACETIME_COMMANDS)('passes contact data to %s only through stdin and returns the parsed result', async (command) => {
      const result = { ...validResult, command };
      await withReadyHelper(
        { success: true, code: 0, signal: null, stdout: JSON.stringify(result), stderr: '', timedOut: false },
        async (spawn, helperPath) => {
          await expect(run(command, readyConfig)).resolves.toEqual(result);
          expect(spawn).toHaveBeenLastCalledWith(helperPath, [command], expect.objectContaining({
            stdin: JSON.stringify({ handle: readyConfig.facetime.targetHandle, identity: readyConfig.facetime.targetName }),
          }));
        },
      );
    });

    it.each(['facetime-ax', 'facetime-ax-v2', 'facetime-ax-v3'])('reports the helper as missing when only %s is installed', async (superseded) => {
      await withReadyHelper(null, async (spawn) => {
        await expect(checkLocalSetup(readyConfig)).resolves.toMatchObject({
          helper: { ok: 'missing', message: expect.stringContaining('Install helper') },
        });
        await expect(run('probe', readyConfig)).rejects.toMatchObject({ status: 409, code: 'helper' });
        expect(spawn.mock.calls.map(([cmd]) => cmd)).toEqual(['system_profiler']);
      }, superseded);
    });

    it('reports non-JSON helper stdout as invalid-helper-result instead of a syntax failure', async () => {
      await withReadyHelper(
        { success: false, code: 1, signal: null, stdout: 'dyld: library not loaded\n', stderr: '', timedOut: false },
        async () => {
          await expect(run('probe', readyConfig)).rejects.toMatchObject({
            name: 'ServerError',
            status: 502,
            code: 'invalid-helper-result',
          });
        },
      );
    });

    it('preserves a native confirmation failure at the bridge boundary', async () => {
      const unconfirmed = {
        ...validResult, ok: false, command: 'hangup', state: 'unknown',
        action: 'press-call-action', message: 'FaceTime action was sent, but its resulting state could not be confirmed',
        errorCode: 'state-unconfirmed',
      };
      await withReadyHelper(
        { success: false, code: 1, signal: null, stdout: JSON.stringify(unconfirmed), stderr: '', timedOut: false },
        async () => {
          await expect(run('hangup', readyConfig)).rejects.toMatchObject({ status: 502, code: 'state-unconfirmed' });
        },
      );
    });
  });
});

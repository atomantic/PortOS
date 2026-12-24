import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import {
  ALLOWED_COMMANDS,
  ALLOWED_COMMANDS_SORTED,
  ALLOWED_EDITORS,
  ALLOWED_EDITORS_SORTED,
  DANGEROUS_SHELL_CHARS,
  validateCommand,
  validateEditorCommand,
  validatePm2Command,
  redactOutput,
  parseCommandArgs
} from './commandSecurity.js'

describe('commandSecurity', () => {
  describe('ALLOWED_COMMANDS', () => {
    // Behavioral tests via validateCommand — avoid tautological Set.has() checks.
    it.each([
      'npm', 'git', 'node', 'docker', 'pm2'
    ])('allows %s through validateCommand', (cmd) => {
      expect(validateCommand(`${cmd} --version`).valid).toBe(true)
    })

    it.each([
      ['rm', 'rm -rf /'],
      ['sudo', 'sudo su'],
      ['chmod', 'chmod 777 /etc'],
      ['chown', 'chown root /etc'],
      ['kill', 'kill -9 1'],
      ['env', 'env']
    ])('rejects %s through validateCommand', (_label, cmd) => {
      const result = validateCommand(cmd)
      expect(result.valid).toBe(false)
      expect(result.error).toMatch(/not in the allowlist|disallowed shell/)
    })

    it('env is not in the allowlist (dumps process secrets)', () => {
      const result = validateCommand('env')
      expect(result.valid).toBe(false)
      expect(result.error).toContain("Command 'env' is not in the allowlist")
    })
  })

  describe('ALLOWED_COMMANDS_SORTED', () => {
    it('should be a sorted array', () => {
      const sorted = [...ALLOWED_COMMANDS_SORTED].sort()
      expect(ALLOWED_COMMANDS_SORTED).toEqual(sorted)
    })

    it('should contain same entries as the Set', () => {
      expect(ALLOWED_COMMANDS_SORTED.length).toBe(ALLOWED_COMMANDS.size)
      for (const cmd of ALLOWED_COMMANDS_SORTED) {
        expect(ALLOWED_COMMANDS.has(cmd)).toBe(true)
      }
    })

    // Anchor against known-safe entries so the allowlist can't silently lose a
    // command everything else depends on. Iterating the array against itself
    // (above) is tautological — these assert real, expected membership.
    it.each(['git', 'gh', 'node', 'npm', 'pm2', 'ls', 'cat', 'echo'])(
      'includes the known-safe command %s',
      (cmd) => {
        expect(ALLOWED_COMMANDS.has(cmd)).toBe(true)
        expect(ALLOWED_COMMANDS_SORTED).toContain(cmd)
      },
    )

    it('does NOT include dangerous commands that were never on the allowlist', () => {
      for (const cmd of ['rm', 'env', 'sudo', 'sh', 'bash', 'eval']) {
        expect(ALLOWED_COMMANDS.has(cmd)).toBe(false)
      }
    })
  })

  describe('DANGEROUS_SHELL_CHARS', () => {
    it.each([
      ['pipe', 'ls | grep foo'],
      ['semicolons', 'ls; rm -rf /'],
      ['ampersands', 'cmd && cmd2'],
      ['backticks', 'echo `whoami`'],
      ['dollar signs', 'echo $PATH'],
      ['parentheses', '$(command)'],
      ['redirect >', 'echo foo > file'],
      ['redirect <', 'cat < file']
    ])('should match %s', (_label, input) => {
      expect(DANGEROUS_SHELL_CHARS.test(input)).toBe(true)
    })

    it.each([
      ['npm install express'],
      ['git commit -m "hello"']
    ])('should not match safe string: %s', (input) => {
      expect(DANGEROUS_SHELL_CHARS.test(input)).toBe(false)
    })
  })

  describe('validateCommand', () => {
    it('should accept a valid simple command', () => {
      const result = validateCommand('npm install')
      expect(result).toEqual({
        valid: true,
        baseCommand: 'npm',
        args: ['install']
      })
    })

    it('should accept commands with multiple args', () => {
      const result = validateCommand('git commit -m "test message"')
      expect(result).toEqual({
        valid: true,
        baseCommand: 'git',
        args: ['commit', '-m', 'test message']
      })
    })

    it('should accept commands with single-quoted args', () => {
      const result = validateCommand("git log --format='%H %s'")
      expect(result).toEqual({
        valid: true,
        baseCommand: 'git',
        args: ['log', "--format=%H %s"]
      })
    })

    it('should accept a bare allowed command', () => {
      const result = validateCommand('pwd')
      expect(result).toEqual({
        valid: true,
        baseCommand: 'pwd',
        args: []
      })
    })

    it.each([
      ['null', null, 'Command is required'],
      ['undefined', undefined, 'Command is required'],
      ['empty string', '', 'Command is required'],
      ['non-string (number)', 123, 'Command is required'],
      ['whitespace-only', '   ', 'Command cannot be empty']
    ])('should reject %s input', (_label, input, expectedError) => {
      const result = validateCommand(input)
      expect(result.valid).toBe(false)
      expect(result.error).toBe(expectedError)
    })

    it('should reject commands with pipe operator', () => {
      const result = validateCommand('npm list | grep express')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Command contains disallowed shell characters')
    })

    it('should reject commands with semicolons', () => {
      const result = validateCommand('npm test; rm -rf /')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Command contains disallowed shell characters')
    })

    it('should reject commands with command substitution', () => {
      const result = validateCommand('npm install $(cat packages.txt)')
      expect(result.valid).toBe(false)
      expect(result.error).toBe('Command contains disallowed shell characters')
    })

    it('should reject commands not in allowlist', () => {
      const result = validateCommand('rm -rf /')
      expect(result.valid).toBe(false)
      expect(result.error).toContain("Command 'rm' is not in the allowlist")
      expect(result.error).toContain('Allowed:')
    })

    it('should reject unknown commands', () => {
      const result = validateCommand('malware execute')
      expect(result.valid).toBe(false)
      expect(result.error).toContain("Command 'malware' is not in the allowlist")
    })

    it('should handle leading/trailing whitespace', () => {
      const result = validateCommand('  npm install  ')
      expect(result.valid).toBe(true)
      expect(result.baseCommand).toBe('npm')
    })

    it('should handle empty quoted strings in args', () => {
      const result = validateCommand('git commit -m ""')
      expect(result.valid).toBe(true)
      expect(result.args).toContain('')
    })
  })

  describe('redactOutput', () => {
    it.each([
      ['SECRET_KEY', '{"SECRET_KEY": "my-secret-123", "name": "test"}', '{"SECRET_KEY": "[REDACTED]", "name": "test"}'],
      ['TOKEN', '{"API_TOKEN": "abc123"}', '{"API_TOKEN": "[REDACTED]"}'],
      ['PASSWORD', '{"DB_PASSWORD": "hunter2"}', '{"DB_PASSWORD": "[REDACTED]"}'],
      ['AUTH', '{"GITHUB_AUTH": "ghp_abc123"}', '{"GITHUB_AUTH": "[REDACTED]"}'],
      ['CREDENTIAL', '{"SERVICE_CREDENTIAL": "cred-xyz"}', '{"SERVICE_CREDENTIAL": "[REDACTED]"}']
    ])('should redact %s values', (_label, input, expected) => {
      expect(redactOutput(input)).toBe(expected)
    })

    it('should not redact non-sensitive keys', () => {
      const input = '{"name": "test", "port": "3000"}'
      const result = redactOutput(input)
      expect(result).toBe(input)
    })

    it('should handle null input', () => {
      expect(redactOutput(null)).toBe(null)
    })

    it('should handle undefined input', () => {
      expect(redactOutput(undefined)).toBe(undefined)
    })

    it('should handle empty string', () => {
      expect(redactOutput('')).toBe('')
    })

    it('should handle plain text without JSON', () => {
      const input = 'Server started on port 3000'
      expect(redactOutput(input)).toBe(input)
    })

    // Operator command output is dotenv / `git config --list` shaped as often
    // as JSON (#12019): the key must name a secret as its own segment.
    it.each([
      ['a dotenv line', 'API_TOKEN=abc123\nPORT=3000', 'API_TOKEN=[REDACTED]\nPORT=3000'],
      ['an exported shell assignment', 'export GITHUB_TOKEN=ghp_example', 'export GITHUB_TOKEN=[REDACTED]'],
      ['a git config key', 'github.token=example\nuser.name=Example', 'github.token=[REDACTED]\nuser.name=Example'],
      ['a kebab-case key', 'my-secret-key=value', 'my-secret-key=[REDACTED]'],
    ])('redacts %s', (_label, input, expected) => {
      expect(redactOutput(input)).toBe(expected)
    })

    it.each([
      ['a key that only contains a secret word', 'author=Example Author'],
      ['an empty assignment', 'API_TOKEN='],
      ['a value on a different line from the key', 'API_TOKEN\n=value'],
    ])('leaves %s alone', (_label, input) => {
      expect(redactOutput(input)).toBe(input)
    })

    it('should redact multiple sensitive values', () => {
      const input = '{"API_KEY": "key1", "SECRET_TOKEN": "tok2", "name": "app"}'
      const result = redactOutput(input)
      expect(result).toContain('"API_KEY": "[REDACTED]"')
      expect(result).toContain('"SECRET_TOKEN": "[REDACTED]"')
      expect(result).toContain('"name": "app"')
    })
  })

  describe('parseCommandArgs', () => {
    it('splits on whitespace when there are no quotes', () => {
      expect(parseCommandArgs('npm run dev')).toEqual(['npm', 'run', 'dev'])
    })

    it('keeps double-quoted segments intact', () => {
      expect(parseCommandArgs('node --opt "arg with spaces"'))
        .toEqual(['node', '--opt', 'arg with spaces'])
    })

    it('keeps single-quoted segments intact', () => {
      expect(parseCommandArgs("git commit -m 'msg with spaces'"))
        .toEqual(['git', 'commit', '-m', 'msg with spaces'])
    })

    it('preserves an empty quoted argument', () => {
      expect(parseCommandArgs('echo ""')).toEqual(['echo', ''])
    })
  })

  describe('pm2 daemon-protection (validatePm2Command via validateCommand)', () => {
    // The shared pm2 daemon runs every app on the machine. These must never reach
    // the shell — `pm2 kill` once took the whole server (incl. PortOS) down.
    it.each([
      'pm2 --silent kill',
      'pm2 --name example --silent delete all',
      'pm2 -sf restart all',
      'pm2 kill',
      'pm2 startup',
      'pm2 unstartup',
      'pm2 stop all',
      'pm2 delete all',
      'pm2 del all',
      'pm2 restart all',
      'pm2 reload all',
      'pm2 scale all 2',
      'pm2 KILL',          // case-insensitive subcommand
      'pm2 stop ALL',      // case-insensitive target
      'pm2 stop --namespace=x all',  // --opt=value split must not hide the target
      'pm2 delete --name=x all',
    ])('rejects %s', (cmd) => {
      const result = validateCommand(cmd)
      expect(result.valid).toBe(false)
      expect(result.error).toMatch(/blocked/)
    })

    it.each([
      'pm2 --silent restart my-app',
      'pm2 --name kill start app.js',
      'pm2 restart my-app --name all',
      'pm2 list',
      'pm2 jlist',
      'pm2 logs my-app',
      'pm2 restart my-app',
      'pm2 stop my-app',
      'pm2 delete my-app',
      'pm2 reload my-app',
      'pm2 describe my-app',
    ])('allows scoped command %s', (cmd) => {
      expect(validateCommand(cmd).valid).toBe(true)
    })

    it('matches installed PM2 option parsing before applying the disruption policy', () => {
      // Load only Commander and declarative flag strings, never PM2's CLI.
      const require = createRequire(import.meta.url)
      const pm2Require = createRequire(require.resolve('pm2'))
      const { Command } = pm2Require('commander')
      const source = readFileSync(require.resolve('pm2/lib/binaries/CLI.js'), 'utf8')
      const flags = [...source.matchAll(/\.option\('([^']+)'/g)].map(match => match[1])
      const globalFlags = flags.slice(0, flags.indexOf('--deep-monitoring') + 1)
      expect(globalFlags.length).toBeGreaterThan(50)
      const parser = new Command()
      for (const flag of globalFlags) parser.option(flag)
      const cases = [
        ['--name', '--watch', 'kill'], ['--name', '--watch', 'delete', 'all'],
        ['-snexample', 'restart', 'all'], ['--', 'kill'],
        ['--unknown', 'start', 'kill'], ['--name=kill', 'start', 'app.js'],
      ]
      for (const flag of globalFlags) {
        const name = flag.match(/--[\w-]+/)[0]
        for (const tail of [['kill'], ['delete', 'all'], ['restart', 'my-app']]) {
          cases.push([name, ...(flag.includes('<') || flag.includes('[') ? ['example'] : []), ...tail])
          if (flag.includes('<')) cases.push([name, '--watch', ...tail])
        }
      }
      for (const args of cases) {
        const parsed = parser.parseOptions(parser.normalize(args)).args
        const verb = (parsed[0] || '').toLowerCase()
        const blocked = ['kill', 'startup', 'unstartup'].includes(verb) ||
          (['stop', 'delete', 'del', 'restart', 'reload', 'gracefulreload', 'scale'].includes(verb) && parsed.slice(1).some(arg => arg.toLowerCase() === 'all'))
        expect(validatePm2Command(args).valid, JSON.stringify(args)).toBe(!blocked)
      }
    })

    it('validatePm2Command is callable directly with arg arrays', () => {
      expect(validatePm2Command(['kill']).valid).toBe(false)
      expect(validatePm2Command(['restart', 'my-app']).valid).toBe(true)
      expect(validatePm2Command(['delete', 'all']).valid).toBe(false)
    })
  })

  describe('validateEditorCommand', () => {
    it('exports a sorted allowlist matching ALLOWED_EDITORS', () => {
      expect(ALLOWED_EDITORS_SORTED).toEqual([...ALLOWED_EDITORS].sort())
      expect(ALLOWED_EDITORS.has('code')).toBe(true)
      expect(ALLOWED_EDITORS.has('cursor')).toBe(true)
      expect(ALLOWED_EDITORS.has('xed')).toBe(true)
      expect(ALLOWED_EDITORS.has('sh')).toBe(false)
    })

    it.each([
      ['blank string', '', null],
      ['whitespace only', '   ', null],
      ['bare allowlisted editor', 'code', 'code'],
      ['legacy dot form', 'code .', 'code'],
      ['legacy cursor dot form', 'cursor .', 'cursor'],
      ['legacy xed dot form', 'xed .', 'xed'],
      ['trimmed spaces', '  nvim   .  ', 'nvim'],
    ])('accepts %s (%j)', (_label, input, expectedEditor) => {
      expect(validateEditorCommand(input)).toEqual({ valid: true, editor: expectedEditor })
    })

    it.each([
      ['non-string', 123, 'INVALID_EDITOR'],
      ['disallowed binary', 'sh -x', 'INVALID_EDITOR'],
      ['vim flag injection', 'vim -u NONE -es -S marker.vim', 'INVALID_EDITOR_ARGS'],
      ['Windows cmd metacharacters', 'code %WINDIR% ^arg', 'INVALID_EDITOR_ARGS'],
      ['shell chaining on dot', 'code .&calc', 'INVALID_EDITOR_ARGS'],
      ['extra flag before dot', 'code --new-window .', 'INVALID_EDITOR_ARGS'],
      ['parent path arg', 'code ..', 'INVALID_EDITOR_ARGS'],
      ['newline injection', 'code\n.', 'INVALID_EDITOR_ARGS'],
      ['null byte injection', 'code\0.', 'INVALID_EDITOR_ARGS'],
    ])('rejects %s', (_label, input, expectedCode) => {
      const result = validateEditorCommand(input)
      expect(result.valid).toBe(false)
      expect(result.code).toBe(expectedCode)
    })
  })
})

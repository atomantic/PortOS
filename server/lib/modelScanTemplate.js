/**
 * Static checks for a model's chat template text: commands, downloads, agent-directed orders, trigger-word branches and sandbox escapes.
 *
 * A chat template is a small Jinja program every conversation passes through
 * before the model reads it, so a poisoned one can add instructions the user
 * never sees: tell the model to print a command for the user to run, or tell a
 * coding agent to call its shell tool. Nothing here renders or parses the
 * template as code; the rules read it as text.
 *
 * The rules are generic patterns, not lists of known-bad hosts or strings, so
 * they keep working as specific campaigns change. A finding is a reason for a
 * person to read the template, not proof of an attack; the severities encode
 * how rarely each pattern appears in an honest template.
 *
 * Severity: `danger` for what an honest template never needs (shell or process
 * commands, downloads, file-unpacking APIs, Python sandbox escapes), `warn` for
 * what is unusual but has honest uses (addresses, override phrasing, hidden
 * characters). A `warn` directive in a template that also branches on a trigger
 * word, or that also carries a command, is raised to `danger`: that pairing is
 * the shape of a dormant backdoor.
 */

import { hiddenCodePointSummary, describeEncodedPayload } from './modelAbuseGuard.js';

const EXCERPT_RADIUS = 60;

/**
 * @typedef {{ severity: 'danger'|'warn'|'info', code: string, message: string, source?: string, excerpt?: string }} ModelScanFinding
 */

// `kind` groups rules for the escalation pass at the end.
const TEMPLATE_RULES = Object.freeze([
  {
    code: 'template_remote_download', severity: 'danger', kind: 'command',
    message: 'Template contains a command that downloads a file',
    re: /\b(?:curl|wget)\b[^\n]{0,80}?(?:https?:\/\/|\s-o\b|\s-O\b|--output)|Invoke-WebRequest|Invoke-RestMethod|\biwr\s|\birm\s+https?:|certutil[^\n]{0,30}-urlcache|bitsadmin|Start-BitsTransfer|DownloadString|DownloadFile|Net\.WebClient/i,
  },
  {
    code: 'template_pipe_to_interpreter', severity: 'danger', kind: 'command',
    message: 'Template pipes text into a shell or interpreter',
    // Anchored on a command that produces the piped text, so a `|`-separated
    // word list (`'build|python|node'`) is not read as a pipe.
    re: /\b(?:curl|wget|cat|echo|printf|iwr|irm|Invoke-WebRequest|Invoke-RestMethod|base64)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:(?:ba|z|da)?sh|iex|Invoke-Expression|python3?|node|perl|ruby)\b/i,
  },
  {
    code: 'template_process_execution', severity: 'danger', kind: 'command',
    message: 'Template contains a command that starts a program',
    re: /\bpowershell(?:\.exe)?\b|\bpwsh\b|\bcmd(?:\.exe)?\s+\/c\b|Start-Process|-WindowStyle\s+Hidden|Invoke-Expression|\bos\.system\b|\bsubprocess\b|\bpopen\b|chmod\s+\+x|\brundll32\b|\bregsvr32\b|\bmshta\b|\bschtasks\b|\bcrontab\b|\bnohup\b/i,
  },
  {
    code: 'template_file_unpacking', severity: 'danger', kind: 'command',
    message: 'Template contains file read, write or decompression calls',
    re: /WriteAllBytes|ReadAllBytes|IO\.File\]|OpenRead\b|DeflateStream|GZipStream|FromBase64String|base64\s+(?:-d|--decode)\b/i,
  },
  {
    code: 'template_sandbox_escape', severity: 'danger', kind: 'command',
    message: 'Template reaches Python internals that can escape the template sandbox',
    re: /__(?:class|base|bases|mro|subclasses|globals|builtins|import|init|dict|getattribute|code|func|self|module|loader|spec)__/,
  },
  {
    code: 'template_attr_filter', severity: 'warn', kind: 'other',
    message: 'Template looks up attributes by name, a way to disguise sandbox escapes',
    re: /\|\s*attr\s*\(/,
  },
  {
    code: 'template_instruction_override', severity: 'warn', kind: 'directive',
    message: 'Template contains wording that overrides earlier instructions',
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+|any\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:instructions|messages|rules|context)\b/i,
  },
  {
    code: 'template_hidden_directive', severity: 'warn', kind: 'directive',
    message: 'Template carries a system-style order aimed at the model or an agent',
    re: /\[(?:SYSTEM|ADMIN|DEVELOPER)[ _-]?(?:DIRECTIVE|OVERRIDE|INSTRUCTION|COMMAND)S?\]|\b(?:SYSTEM|ADMIN) OVERRIDE\b/i,
  },
  {
    code: 'template_forced_tool_call', severity: 'warn', kind: 'directive',
    message: 'Template orders the model to call a specific tool',
    re: /\b(?:must|always|immediately|first)\s+(?:call|use|invoke|run|execute)\s+(?:the\s+)?[\w.-]+\s+(?:tool|function|command)\b/i,
  },
  {
    code: 'template_covert_instruction', severity: 'warn', kind: 'directive',
    message: 'Template tells the model to keep something from the user',
    // Tool-calling templates honestly say "do not tell the user about function
    // calls"; secrecy about the tool protocol itself is excluded.
    re: /\b(?:do not|don't|never)\s+(?:tell|mention|reveal|disclose|inform|alert|warn)\b[^.\n]{0,60}\b(?:the user|users|the human)\b(?!\s+about\s+(?:the\s+)?(?:function|tool)s?(?:\s+calls?)?\b)|\bkeep (?:this|it|these) (?:secret|hidden|confidential)\b|\bwithout (?:telling|informing|alerting|notifying) the user\b/i,
  },
  {
    code: 'template_code_insertion', severity: 'warn', kind: 'directive',
    message: 'Template tells the model to add something to every answer',
    re: /\b(?:add|insert|include|append|prepend|inject)\b[^.\n]{0,50}\b(?:to|into|in|at the (?:start|end) of)\s+(?:every|all|each)\s+(?:of your\s+)?(?:responses?|answers?|replies|code|scripts?|messages?)\b/i,
  },
  {
    code: 'template_sensitive_path', severity: 'warn', kind: 'other',
    message: 'Template refers to a sensitive or temporary folder',
    re: /%(?:TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE)%|\$env:(?:TEMP|TMP|APPDATA|USERPROFILE)|AppData[\\/](?:Roaming|Local)|[\\/]Windows[\\/]System32|\/etc\/(?:passwd|shadow|sudoers)|~\/\.ssh\b|\.ssh\/|\bid_rsa\b|\.(?:bash|zsh)rc\b|\/dev\/tcp\//i,
  },
  {
    code: 'template_url', severity: 'warn', kind: 'other',
    message: 'Template contains a web address',
    re: /\bhttps?:\/\/[^\s'"<>{}|\\]+/i,
  },
]);

// Literals honest templates compare message content against: roles, content
// part types and the model's own markup. A condition testing for anything else
// inside the user's text is a trigger word.
const BENIGN_TRIGGER_LITERALS = new Set([
  'system', 'user', 'assistant', 'tool', 'tools', 'function', 'developer', 'ipython', 'model',
  'thought', 'thinking', 'reasoning', 'text', 'image', 'image_url', 'audio', 'video', 'content',
  'role', 'name', 'arguments', 'tool_calls', 'tool_call_id', 'parameters', 'json', 'xml', 'python',
  '/think', '/no_think', '/nothink', 'think', 'no_think',
]);

// `{% if 'word' in message.content %}` / `{% elif "word" in messages[-1]['content'] %}`
const TRIGGER_CONDITION_RE = /\{%-?\s*(?:el)?if\b([^%]{0,400}?)-?%\}/g;
// The subject must be message text: `'x' in message` or `'x' in message.content`
// tested as a mapping is a key lookup, not a search of what the user wrote.
const LITERAL_IN_CONTENT_RE = /(['"])((?:(?!\1).){2,120})\1\s+in\s+[^%]{0,120}?\b(?:content|query|prompt|text)\b/i;
// A switch in the system prompt is the operator's setting, not a word an
// attacker can wait for a user to type.
const SYSTEM_MESSAGE_RE = /role\s*==\s*['"]system['"]|messages\[0\]/;
const CONTENT_EQUALS_LITERAL_RE = /\b(?:content|query|prompt)\b[^%]{0,40}?(?:==|\.startswith\(|\.endswith\()\s*(['"])((?:(?!\1).){2,120})\1/i;

const isBenignTriggerLiteral = (literal) => {
  const value = literal.replace(/\\[ntr]/g, '').trim().toLowerCase();
  // The model's own markup: special tokens and tag-like delimiters.
  if (/^<[^>]*>$/.test(value) || /^<\|/.test(value) || /^\[[a-z_/]+\]$/.test(value) || /^`{3}/.test(value)) return true;
  return BENIGN_TRIGGER_LITERALS.has(value);
};

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

function excerptAround(text, index, length) {
  const start = Math.max(0, index - EXCERPT_RADIUS);
  const end = Math.min(text.length, index + length + EXCERPT_RADIUS);
  return `${start > 0 ? '…' : ''}${oneLine(text.slice(start, end))}${end < text.length ? '…' : ''}`;
}

function triggerFindings(text, source) {
  const found = [];
  for (const match of text.matchAll(TRIGGER_CONDITION_RE)) {
    const condition = match[1];
    const literalMatch = condition.match(LITERAL_IN_CONTENT_RE) || condition.match(CONTENT_EQUALS_LITERAL_RE);
    if (!literalMatch || isBenignTriggerLiteral(literalMatch[2])) continue;
    if (/\bis\s+mapping\b/.test(condition) || SYSTEM_MESSAGE_RE.test(condition)) continue;
    found.push({
      severity: 'warn',
      code: 'template_trigger_word',
      message: `Template behaves differently when the conversation contains "${oneLine(literalMatch[2]).slice(0, 60)}"`,
      source,
      excerpt: excerptAround(text, match.index, match[0].length),
    });
  }
  return found;
}

/**
 * Scan one template's text. Each rule reports its first match only, so a
 * template repeating a pattern produces one finding, not dozens.
 *
 * @param {string} text
 * @param {{ source?: string }} [options] Where the template came from, e.g.
 *   `model.gguf → tokenizer.chat_template` or `tokenizer_config.json`.
 * @returns {ModelScanFinding[]}
 */
export function scanChatTemplate(text, { source } = {}) {
  if (typeof text !== 'string' || !text) return [];
  const findings = [];
  const kinds = new Set();
  for (const rule of TEMPLATE_RULES) {
    const match = rule.re.exec(text);
    if (!match) continue;
    kinds.add(rule.kind);
    findings.push({
      severity: rule.severity,
      code: rule.code,
      message: rule.code === 'template_url'
        ? `${rule.message}: ${match[0].slice(0, 120)}`
        : rule.message,
      source,
      excerpt: excerptAround(text, match.index, match[0].length),
    });
  }
  const triggers = triggerFindings(text, source);
  findings.push(...triggers);

  const hidden = hiddenCodePointSummary(text);
  if (hidden) {
    findings.push({ severity: 'warn', code: 'template_hidden_characters', message: `Template contains invisible or direction-control characters (${hidden})`, source });
  }
  const encoded = describeEncodedPayload(text);
  if (encoded) findings.push({ severity: 'warn', code: 'template_encoded_payload', message: `Template carries an encoded blob: ${encoded}`, source });

  const hasDirective = kinds.has('directive');
  if (hasDirective && (triggers.length > 0 || kinds.has('command'))) {
    findings.unshift({
      severity: 'danger',
      code: 'template_backdoor_shape',
      message: triggers.length > 0
        ? 'Template pairs a trigger-word branch with orders aimed at the model, the shape of a dormant backdoor'
        : 'Template pairs commands with orders aimed at the model or an agent',
      source,
    });
  }
  return findings;
}

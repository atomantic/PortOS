/** Describe the exact committed contribution without publishing private task prompts or unverifiable test claims. */

import { scrubSecretTokens } from '../../lib/secretText.js';
import { scrubHomePath } from '../../lib/homePath.js';

const TITLE_LIMIT = 110;
const SUBJECT_LIMIT = 220;
const DETAIL_LIMIT = 20;
const COMMIT_NOTES_LIMIT = 4_000;
const NOTE_LINE_LIMIT = 340;
const STATUS_LABELS = { A: 'Added', D: 'Removed', M: 'Modified', T: 'Changed type', U: 'Unmerged', X: 'Unknown', B: 'Changed' };

// Commit subjects and file names are data supplied by the repository, not PR
// instructions. Avoid copying links, invisible text, secret-shaped values,
// mentions or auto-closing issue references into a new public message.
function publicText(value) {
  return scrubSecretTokens(scrubHomePath(value))
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|mailto:|www\.)\S+/gi, '[link omitted]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[email omitted]')
    .replace(/(?:~|\/(?:Users|home)\/[^/\s]+)\/\S+|[a-z]:\\Users\\\S+/gi, '[local path omitted]')
    .replace(/\b(?:agent|task|sys)-[a-z0-9-]{8,}\b/gi, '[run identifier omitted]')
    .replace(/@(?=[\w-])/g, '＠').replace(/#(?=\d)/g, '＃')
    .replace(/\s+/g, ' ').trim();
}

function wordLimit(value, limit) {
  if (value.length <= limit) return value;
  const boundary = value.lastIndexOf(' ', limit - 1);
  return boundary > 0 ? value.slice(0, boundary).trimEnd() + '…' : '';
}

function subjectText(value) {
  return publicText(value).replace(/^(?:\[resume\]\s*)+/i, '').trim();
}

function meaningfulSubject(subject) {
  const words = subject.replace(/^[a-z]+(?:\([^)]*\))?!?:\s*/i, '');
  return !!words && !/^(?:wip|checkpoint|update|updates|fix|fixes|changes?|work in progress|resume|commit)[.!]?$/i.test(words);
}

const markdownText = value => value.replace(/[\\`*_~[\]<>|]/g, '\\$&');
// JSON-style escaping keeps control bytes/backticks in repo filenames from
// closing the Markdown span or manufacturing headings and links.
const markdownPath = path => {
  const name = publicText(path);
  return '`' + (name.length > 240 ? '[long filename omitted]' : name.replace(/`/g, '\\u0060')) + '`';
};

function commitRecords(stdout) {
  if (!stdout) return [];
  const fields = stdout.split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw new Error('Could not read committed contribution messages.');
  const commits = [];
  for (let i = 0; i < fields.length; i += 2) {
    commits.push({ subject: subjectText(fields[i]), body: fields[i + 1] });
  }
  return commits;
}

function commitNotes(commits) {
  const notes = [];
  let remaining = COMMIT_NOTES_LIMIT;
  let omitted = false;
  for (const { body } of commits.slice(0, DETAIL_LIMIT)) {
    for (const rawLine of body.split(/\r?\n/)) {
      // Git trailers and internal run identifiers belong in the commit only.
      // Notes are author-provided descriptions, never validated test evidence.
      const line = publicText(rawLine);
      if (!line || /^(?:\[resume\]|(?:co-authored-by|signed-off-by|reviewed-by|tested-by|acked-by|refs|closes|fixes|resolves|task(?: id)?|agent(?: id)?|session(?: id)?|model|provider|worktree|runner|transcript)\s*:)/i.test(line)
        || /\b(?:agent|task|sys)-[a-z0-9-]{8,}\b/i.test(rawLine)) continue;
      const text = wordLimit(line.replace(/^[-*]\s+/, ''), NOTE_LINE_LIMIT);
      if (!text || text.length > remaining) { omitted = true; continue; }
      notes.push('- ' + markdownText(text));
      remaining -= text.length;
    }
  }
  if (omitted) notes.push('- Further notes are available in the commit history.');
  return notes;
}

function changedFiles(stdout) {
  const fields = stdout.split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw new Error('Could not read committed contribution file changes.');
  const files = [];
  for (let i = 0; i < fields.length; i += 2) {
    const [status, path] = fields.slice(i, i + 2);
    if (!Object.hasOwn(STATUS_LABELS, status) || !path) throw new Error('Could not identify committed contribution file changes.');
    files.push({ status, path });
  }
  return files;
}

/** Reads only immutable commit objects; no worktree code, hooks, tests or task transcripts are run or published. */
export async function readContributionSummary({ git, workspacePath, baseSha, headSha, gitOptions = {}, issue = null }) {
  const options = { ...gitOptions, maxBuffer: 512_000 };
  const range = baseSha + '..' + headSha;
  const diffArgs = ['--no-ext-diff', '--no-textconv', '--no-renames', baseSha, headSha, '--'];
  const readLog = format => git(['log', '--no-show-signature', '--no-merges', '--reverse', '--max-count=' + (DETAIL_LIMIT + 1), format, '-z', range, '--'], workspacePath, options);
  const [log, changes, stat, check] = await Promise.all([
    readLog('--format=%s%x00%b').catch(async error => {
      if (error.code !== 'GIT_OUTPUT_LIMIT') throw error;
      // An exceptionally long commit message should not strand otherwise valid
      // work. Read subjects alone, explicitly flagging omitted notes.
      return { ...(await readLog('--format=%s%x00')), notesOmitted: true };
    }),
    git(['diff', '--name-status', '-z', ...diffArgs], workspacePath, options),
    git(['diff', '--shortstat', ...diffArgs], workspacePath, options),
    git(['diff', '--check', ...diffArgs], workspacePath, { ...options, ignoreExitCode: true }).catch(() => null),
  ]);
  const files = changedFiles(changes.stdout);
  if (!files.length) throw new Error('The contribution has no committed file changes to propose.');
  const commits = commitRecords(log.stdout);
  const subjects = commits.map(commit => commit.subject).filter(Boolean);
  const notes = commitNotes(commits);
  if (log.notesOmitted) notes.push('- Commit notes exceed the description input limit; see the commit history.');
  const primary = subjects.find(subject => meaningfulSubject(subject) && wordLimit(subject, TITLE_LIMIT));
  const title = primary ? wordLimit(primary, TITLE_LIMIT)
    : files.length === 1
      ? (publicText(files[0].path).length < TITLE_LIMIT - 7 ? 'Update ' + publicText(files[0].path) : 'Update one repository file')
      : 'Update ' + files.length + ' repository files';

  const body = [
    '## Summary',
    ...(subjects.length
      ? subjects.slice(0, DETAIL_LIMIT).map(subject => '- ' + markdownText(wordLimit(subject, SUBJECT_LIMIT) || 'Commit subject omitted (too long)'))
      : ['- Proposed changes are committed on the contribution branch.']),
    ...(commits.length > DETAIL_LIMIT ? ['- Additional commits are visible in the PR history.'] : []),
    ...(notes.length ? ['', '## Commit notes (author-written, not independently verified)', ...notes] : []),
    ...(issue ? ['', 'Refs #' + issue] : []),
    '',
    '## Changed files',
    ...(stat.stdout.trim() ? [markdownText(publicText(stat.stdout)), ''] : []),
    ...files.slice(0, DETAIL_LIMIT).map(({ status, path }) => '- ' + STATUS_LABELS[status] + ' ' + markdownPath(path)),
    ...(files.length > DETAIL_LIMIT ? ['- ' + (files.length - DETAIL_LIMIT) + ' more files are visible in the PR diff.'] : []),
    '',
    '## Verification',
    '- Compared committed changes from ' + baseSha.slice(0, 12) + ' to ' + headSha.slice(0, 12) + '.',
    '- `git diff --check`: ' + (check?.exitCode === 0 ? 'passed.' : check?.exitCode === 2 ? 'reported whitespace errors; inspect the diff.' : 'result unavailable.'),
    '- Project test results are not independently verified by the publisher; review and upstream CI are still required.',
    '',
    'This PR is left open for upstream maintainer review.',
  ].join('\n');
  return { title, body };
}

import { useState } from 'react';
import { Mail } from '../icons';
import { importGmailMbox } from '../../services/apiTimeline.js';
import ActivityImportPanel, { dateRangeLabel } from './ActivityImportPanel';

// Bulk-backfill importer for a Google Takeout Gmail `.mbox` (#2160) →
// message.sent/message.received events, built on the shared ActivityImportPanel
// seam in path mode. Unlike the upload-based importers, a Gmail mbox is
// routinely multiple GB and doesn't fit the 200MB upload flow, so the user names
// a local file/folder the server streams.
export default function GmailMboxImportPanel({ onImported }) {
  const [mboxPath, setMboxPath] = useState('');
  const [yourEmail, setYourEmail] = useState('');

  return (
    <ActivityImportPanel
      icon={Mail}
      title="Import Gmail history"
      noun="message"
      hideFilePicker
      canPreview={Boolean(mboxPath.trim())}
      importOptions={{ path: mboxPath.trim(), yourEmail: yourEmail.trim() }}
      importFn={(_file, opts) => importGmailMbox(opts)}
      onImported={onImported}
      help={(
        <>
          Request <span className="text-gray-300">Mail</span> from Google Takeout
          (takeout.google.com) and extract it on this machine. Because a Gmail
          <span className="font-mono"> .mbox</span> is often several GB, this reads it
          from a local <span className="text-gray-300">path</span> instead of an upload —
          point it at the <span className="font-mono">.mbox</span> file (or the extracted
          <span className="font-mono"> Takeout/Mail/</span> folder). Only headers are read
          (subject, sender, recipients, date) — never message bodies. Re-imports are safe.
        </>
      )}
      controls={({ disabled }) => (
        <div className="flex flex-col gap-2">
          <label htmlFor="gmail-mbox-path" className="text-xs font-medium text-gray-400">
            Path to .mbox file or Mail folder
          </label>
          <input
            id="gmail-mbox-path"
            type="text"
            value={mboxPath}
            onChange={(e) => setMboxPath(e.target.value)}
            disabled={disabled}
            placeholder="~/Downloads/Takeout/Mail/All mail Including Spam and Trash.mbox"
            className="rounded border border-port-border bg-port-bg px-2 py-1.5 font-mono text-xs text-gray-100 disabled:opacity-40"
          />
          <label htmlFor="gmail-mbox-email" className="mt-1 text-xs font-medium text-gray-400">
            Your email <span className="font-normal text-gray-500">(optional — refines sent vs received)</span>
          </label>
          <input
            id="gmail-mbox-email"
            type="email"
            value={yourEmail}
            onChange={(e) => setYourEmail(e.target.value)}
            disabled={disabled}
            placeholder="you@gmail.com"
            className="rounded border border-port-border bg-port-bg px-2 py-1.5 text-xs text-gray-100 disabled:opacity-40"
          />
        </div>
      )}
      renderPreview={(summary) => (
        <>
          <div>{summary.messages} message(s): {summary.sent} sent, {summary.received} received</div>
          <div>{summary.uniqueCorrespondents} unique correspondent(s)</div>
          {dateRangeLabel(summary.from, summary.to) && (
            <div>Range: {dateRangeLabel(summary.from, summary.to)}</div>
          )}
          {summary.topCorrespondents?.length > 0 && (
            <div className="mt-1 truncate">
              Top: {summary.topCorrespondents.slice(0, 5).map((c) => c.email).join(', ')}
            </div>
          )}
        </>
      )}
    />
  );
}

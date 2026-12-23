import { useId } from 'react';
import { Link } from '../../lib/router/index.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import Modal from '../ui/Modal.jsx';
import MarkdownOutput from '../cos/MarkdownOutput.jsx';
import releaseNotes from '../../../../.changelog/RELEASE.md?raw';

const ACTION = 'inline-flex min-h-[44px] items-center justify-center rounded-lg border border-port-border px-3 py-2 text-sm hover:border-port-accent';

export default function VersionSetupGuide({ onClose }) {
  const titleId = useId();

  return (
    <Modal open onClose={onClose} ariaLabelledBy={titleId} size="xl"
      panelClassName="port-opaque-surface bg-port-card border border-port-border rounded-xl p-4 space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs text-port-text-muted">PortOS v{__APP_VERSION__}</p>
          <h2 id={titleId} className="text-lg font-semibold">What&apos;s new and setup</h2>
        </div>
        <button type="button" className={ACTION} onClick={onClose}>Close</button>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <Link className={ACTION} to="/capabilities" onClick={onClose}>Setup &amp; Capabilities</Link>
        <Link className={ACTION} to={`/apps/${PORTOS_APP_ID}/update`} onClick={onClose}>Manage updates</Link>
      </div>
      <section aria-label="Installed release notes" className="rounded-lg border border-port-border bg-port-bg p-3">
        <MarkdownOutput content={releaseNotes} allowImages={false} />
      </section>
    </Modal>
  );
}

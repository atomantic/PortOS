import { Suspense, useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { PORTOS_APP_ID } from '../../lib/appIdentity.js';
import { lazyWithReload } from '../../lib/lazyWithReload';
import Modal from '../ui/Modal.jsx';
import MarkdownOutput from '../cos/MarkdownOutput.jsx';
import releaseNotes from '../../../../.changelog/RELEASE.md?raw';

const GettingStarted = lazyWithReload(() => import('./GettingStarted.jsx'));
const ACTION = 'inline-flex min-h-[44px] items-center justify-center rounded-lg border px-3 py-2 text-sm hover:border-port-accent';
const stepClass = active => `${ACTION} ${active ? 'border-port-accent text-port-accent' : 'border-port-border'}`;

export default function VersionSetupGuide({ onClose }) {
  const titleId = useId();
  const [setup, setSetup] = useState(false);

  return (
    <Modal open onClose={onClose} ariaLabelledBy={titleId} size="xl"
      panelClassName="port-opaque-surface bg-port-card border border-port-border rounded-xl p-4 space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-xs text-port-text-muted">PortOS v{__APP_VERSION__}</p>
          <h2 id={titleId} className="text-lg font-semibold">What&apos;s new and setup</h2>
        </div>
        <button type="button" className={stepClass(false)} onClick={onClose}>Close</button>
      </header>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={stepClass(!setup)}
          aria-pressed={!setup} onClick={() => setSetup(false)}>1. What&apos;s new</button>
        <button type="button" className={stepClass(setup)}
          aria-pressed={setup} onClick={() => setSetup(true)}>2. Set up features</button>
        <Link className={stepClass(false)} to={`/apps/${PORTOS_APP_ID}/update`}>Manage updates</Link>
      </div>
      {setup ? (
        <Suspense fallback={<p role="status">Opening setup…</p>}>
          <GettingStarted showAccessError groupConfigured />
        </Suspense>
      ) : (
        <section aria-label="Installed release notes" className="rounded-lg border border-port-border bg-port-bg p-3">
          <MarkdownOutput content={releaseNotes} allowImages={false} />
        </section>
      )}
    </Modal>
  );
}

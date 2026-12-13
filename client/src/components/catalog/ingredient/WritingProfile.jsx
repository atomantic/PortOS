import { useState } from 'react';
import { BookOpen, Pencil } from '../../icons';
import MarkdownOutput from '../../cos/MarkdownOutput';
import { plural } from '../../../lib/formatters';

// Read the same draft Save will commit. Switching views never writes to the
// catalog, and the mounted editor keeps local state such as pending tag input.
export default function WritingProfile({ draft, fields, cover, readOnly, children }) {
  const { name, payload, tags } = draft;
  const sections = fields.filter(([key]) => typeof payload[key] === 'string' && payload[key].trim());
  const [editing, setEditing] = useState(() => !sections.length);
  const showEditor = editing && !readOnly;
  const words = sections.reduce((count, [key]) => count + payload[key].trim().split(/\s+/).length, 0);
  return (
    <div className="@container min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <span className="inline-flex items-center gap-2 text-sm text-port-text-muted">
          <BookOpen size={16} aria-hidden="true" />
          {plural(words, 'word')}
        </span>
        {!readOnly && (
          <button type="button" onClick={() => setEditing(!editing)}
            className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-port-accent/50 px-4 text-sm font-medium text-port-accent hover:bg-port-accent/10">
            {showEditor ? <BookOpen size={16} aria-hidden="true" /> : <Pencil size={16} aria-hidden="true" />}
            {showEditor ? 'Preview' : 'Edit text & tags'}
          </button>
        )}
      </div>
      <div hidden={!showEditor}>{children}{showEditor && cover}</div>
      {!showEditor && (
        <article className="min-w-0 rounded-xl border border-port-border bg-port-card px-4 py-5 @xl:px-10 @xl:py-9 [overflow-wrap:anywhere]">
          <div className="mx-auto max-w-[68ch] space-y-6">
            <header className="space-y-3">
              <h2 className="text-2xl @xl:text-3xl font-semibold tracking-tight text-white">{name || '(untitled)'}</h2>
              {!!tags.length && <ul className="flex flex-wrap gap-2" aria-label="Tags">
                {tags.map(tag => <li key={tag} className="rounded-md bg-port-bg px-2 py-1 text-xs text-port-text-muted">{tag}</li>)}
              </ul>}
            </header>
            {cover}
            {!sections.length && <p className="text-port-text-muted">No text yet.</p>}
            {sections.map(([key, label]) => (
              <section key={key} className="border-t border-port-border pt-4 space-y-3 [&_p]:text-base [&_p]:leading-7 [&_p+p]:mt-4 [&_li]:text-base [&_li]:leading-7 [&_h4]:text-lg [&_h4]:my-3 [&_pre]:overflow-x-auto">
                <h3 className="text-xs font-semibold uppercase tracking-widest text-port-accent">{label}</h3>
                <MarkdownOutput content={payload[key]} baseLevel={4} preserveLineBreaks allowImages={false} />
              </section>
            ))}
          </div>
        </article>
      )}
    </div>
  );
}

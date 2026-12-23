/**
 * Board game rulebook: ordered sections, each edited in place, reordered, and curated draft → approved, plus the AI writer.
 */

import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea.jsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import useBaselineDraft from '../../hooks/useBaselineDraft';
import { Check, ChevronDown, ChevronUp, Plus, Trash2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import TabletopWriterPanel from './TabletopWriterPanel.jsx';
import useMounted from '../../hooks/useMounted';
import { TABLETOP_ITEM_STATUS, TABLETOP_LIMITS } from '../../lib/tabletop.js';
import {
  addTabletopSections, deleteTabletopSection, updateTabletopSection,
} from '../../services/apiTabletop.js';

const silent = { silent: true };
const INPUT = 'w-full min-h-[44px] rounded-lg border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const ICON_BUTTON = 'inline-flex h-11 w-11 items-center justify-center rounded-lg border border-port-border text-gray-300 hover:text-white disabled:opacity-30';

export default function TabletopRulebookPanel({ game, mutate, onDirtyChange, writer }) {
  const [newTitle, setNewTitle] = useState('');
  const [adding, setAdding] = useState(false);
  const addingRef = useRef(false);
  const mounted = useMounted();

  const addSection = async (event) => {
    event.preventDefault();
    if (addingRef.current || !newTitle.trim()) return;
    addingRef.current = true;
    setAdding(true);
    const submitted = newTitle;
    try {
      const next = await mutate(() => addTabletopSections(game.id, [{ title: newTitle.trim() }], silent));
      if (next) setNewTitle((current) => (current === submitted ? '' : current));
    } finally {
      addingRef.current = false;
      if (mounted.current) setAdding(false);
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <TabletopWriterPanel
        writer={writer}
        game={game}
        target="rulebook"
        placeholder="Write the full rulebook: components overview, setup, turn structure, scoring and end of game."
        onAdd={async (sections) => Boolean(await mutate(
          () => addTabletopSections(game.id, sections, silent),
          `${sections.length} section${sections.length === 1 ? '' : 's'} added as drafts`,
        ))}
      />

      {game.rulebook.length ? (
        <ol className="space-y-3">
          {game.rulebook.map((section, index) => (
            <SectionEditor
              key={section.id}
              game={game}
              section={section}
              index={index}
              count={game.rulebook.length}
              mutate={mutate}
              onDirtyChange={onDirtyChange}
            />
          ))}
        </ol>
      ) : (
        <div className="rounded-xl border border-dashed border-port-border py-12 text-center text-sm text-gray-500">
          No rulebook sections yet.
        </div>
      )}

      <form onSubmit={addSection} className="flex flex-wrap gap-2">
        <label htmlFor="tabletop-new-section" className="sr-only">New section title</label>
        <input
          id="tabletop-new-section"
          value={newTitle}
          onChange={(e) => setNewTitle(e.target.value)}
          maxLength={TABLETOP_LIMITS.SECTION_TITLE_MAX}
          placeholder="Setup"
          className={`${INPUT} min-w-0 flex-1`}
        />
        <button
          type="submit"
          disabled={!newTitle.trim() || adding}
          className="port-btn port-btn-primary min-h-[44px] gap-2"
        >
          <Plus className="h-4 w-4" aria-hidden="true" /> {adding ? 'Adding…' : 'Add section'}
        </button>
      </form>
    </div>
  );
}

function SectionEditor({ game, section, index, count, mutate, onDirtyChange }) {
  const baseline = useMemo(() => ({ title: section.title, body: section.body }), [section.title, section.body]);
  const [draft, setDraft] = useBaselineDraft(baseline);
  const { title, body } = draft;
  const [saving, setSaving] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const dirty = title !== baseline.title || body !== baseline.body;
  useEffect(() => {
    onDirtyChange?.(`section:${section.id}`, dirty);
    return () => onDirtyChange?.(`section:${section.id}`, false);
  }, [dirty, onDirtyChange, section.id]);
  const approved = section.status === TABLETOP_ITEM_STATUS.APPROVED;
  const idp = `tabletop-sec-${section.id}`;
  const patch = (fields, message) => mutate(() => updateTabletopSection(game.id, section.id, fields, silent), message);

  const overLimit = isTextOverLimit(body, TABLETOP_LIMITS.SECTION_BODY_MAX);
  const save = async (event) => {
    event.preventDefault();
    if (!title.trim() || overLimit) return;
    setSaving(true);
    const submitted = draft;
    const next = await patch({ title: title.trim(), body }, 'Section saved');
    setSaving(false);
    // The server trims. Adopt that text so a saved section does not stay dirty, unless the user kept typing mid-save.
    const saved = next?.rulebook?.find((s) => s.id === section.id);
    if (saved) setDraft((d) => (d === submitted ? { title: saved.title, body: saved.body } : d));
  };

  return (
    <li className="rounded-xl border border-port-border bg-port-card p-4">
      <form onSubmit={save} className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={`${idp}-title`} className="sr-only">Section title</label>
          <input
            id={`${idp}-title`}
            value={title}
            onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            maxLength={TABLETOP_LIMITS.SECTION_TITLE_MAX}
            className={`${INPUT} min-w-0 flex-1 font-medium`}
          />
          <button type="button" onClick={() => patch({ position: index - 1 })} disabled={index === 0} aria-label={`Move ${section.title} up`} className={ICON_BUTTON}>
            <ChevronUp className="h-4 w-4" aria-hidden="true" />
          </button>
          <button type="button" onClick={() => patch({ position: index + 1 })} disabled={index === count - 1} aria-label={`Move ${section.title} down`} className={ICON_BUTTON}>
            <ChevronDown className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <label htmlFor={`${idp}-body`} className="sr-only">Section text</label>
        <LimitedTextarea
          id={`${idp}-body`}
          value={body}
          onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
          limit={TABLETOP_LIMITS.SECTION_BODY_MAX}
          rows={Math.min(16, Math.max(4, body.split('\n').length + 1))}
          className={INPUT}
        />
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            disabled={!dirty || saving || !title.trim() || overLimit}
            className="port-btn port-btn-primary min-h-[44px]"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            onClick={() => patch({ status: approved ? TABLETOP_ITEM_STATUS.DRAFT : TABLETOP_ITEM_STATUS.APPROVED })}
            className={`inline-flex min-h-[44px] items-center gap-2 rounded-lg border px-3 text-sm ${approved ? 'border-port-success/40 text-port-success' : 'border-port-border text-gray-300 hover:text-white'}`}
          >
            <Check className="h-4 w-4" aria-hidden="true" /> {approved ? 'Approved — mark draft' : 'Approve'}
          </button>
          {confirmingDelete ? (
            <InlineConfirmRow
              question={`Delete "${section.title}"?`}
              onConfirm={() => mutate(() => deleteTabletopSection(game.id, section.id, silent), 'Section deleted')}
              onCancel={() => setConfirmingDelete(false)}
            />
          ) : (
            <button
              type="button"
              onClick={() => setConfirmingDelete(true)}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-port-border px-3 text-sm text-gray-300 hover:border-port-error hover:text-port-error"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" /> Delete
            </button>
          )}
        </div>
      </form>
    </li>
  );
}

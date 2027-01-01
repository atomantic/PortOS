import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { Loader2, Globe, NotebookPen, PanelLeftClose, Sparkles } from '../../icons';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import CatalogCastPanel from '../../CatalogCastPanel';
import TabPills, { TabPanel } from '../../ui/TabPills';
import Field from '../../ui/FormField';
import {
  updatePipelineSeries,
  generateSeriesTitleLogo,
  SERIES_TITLE_LOGO_MAX,
} from '../../../services/apiPipeline.js';
import AuthorPicker from '../AuthorPicker';
import { sortByLabel } from '../../../lib/sortByLabel.js';
import { recommendStructure, describeStructure } from '../../../lib/seasonStructure';
import RecordRenderPinRow from '../../imageGen/RecordRenderPinRow';
import { LOGLINE_MAX, PREMISE_MAX, STYLE_NOTES_MAX } from '../../../../../server/lib/universe/universeBibleLimits.js';
import StyleGuideSection from './StyleGuideSection';
import FactReferenceSection from './FactReferenceSection';
import CharacterArcsSection from './CharacterArcsSection';

// Mirrors `STYLE_PROMPT_OVERRIDE_MODES` on the server (series.js). The
// default lives there too — keep this list in sync if a new mode lands.
export const STYLE_OVERRIDE_LIMIT = 1000;
export const STYLE_OVERRIDE_MODE_DEFAULT = 'prepend';
const STYLE_OVERRIDE_MODE_TABS = [
  { id: 'prepend', label: 'Prepend' },
  { id: 'append', label: 'Append' },
  { id: 'override', label: 'Replace' },
];

function StructureHint({ total }) {
  const structure = recommendStructure(total);
  if (!structure) {
    return (
      <span className="text-xs text-gray-500 italic">
        Enter total issues — we'll suggest a volume/season split (norm: 6–10 per volume).
      </span>
    );
  }
  return (
    <span className="text-xs text-gray-400">
      Suggested: <span className="text-port-accent">{describeStructure(structure)}</span>
    </span>
  );
}

export default function BibleSidebar({ series, universes, universesError, universesRetry, patchSeries, rollbackSeries, onSeriesUpdate, onFlushPending, onCollapse }) {
  const [generatingLogo, setGeneratingLogo] = useState(false);
  const handleGenerateLogo = async () => {
    // Server reads from disk — flush dirty edits so the LLM sees fresh fields.
    if (onFlushPending && await onFlushPending() === null) return;
    setGeneratingLogo(true);
    const result = await generateSeriesTitleLogo(series.id, undefined, { silent: true }).catch((err) => {
      toast.error(err.message || 'Failed to design logo');
      return null;
    });
    setGeneratingLogo(false);
    if (!result) return;
    onSeriesUpdate?.(result.series);
    toast.success('Logo concept designed');
  };

  return (
    <section className="px-3 py-3 space-y-4">
      <div className="flex items-center justify-between">
        <h2 className="text-xs uppercase tracking-wider text-gray-500">Bible</h2>
        <button
          type="button"
          onClick={onCollapse}
          className="min-h-[44px] min-w-[44px] items-center justify-center hidden lg:inline-flex p-1.5 rounded text-gray-500 hover:text-white hover:bg-port-bg"
          title="Collapse bible sidebar"
          aria-label="Collapse bible sidebar"
        >
          <PanelLeftClose size={14} />
        </button>
      </div>

      <Field compact label="Name">
        <input
          value={series.name || ''}
          onChange={(e) => patchSeries({ name: e.target.value })}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          maxLength={200}
        />
      </Field>
      <Field compact label="Author (cover byline + title screen)">
        <AuthorPicker
          value={series.authorId}
          byline={series.author}
          onChange={(authorId, name) => patchSeries({ authorId: authorId || null, author: name })}
        />
      </Field>
      <Field compact label="Logline">
        <input
          value={series.logline || ''}
          onChange={(e) => patchSeries({ logline: e.target.value })}
          placeholder="One-sentence pitch"
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          maxLength={LOGLINE_MAX}
        />
      </Field>
      <Field compact label="Target issues / episodes">
        <div className="flex items-center gap-3 flex-wrap">
          <input
            aria-label="Target issues or episodes"
            type="number"
            min={0}
            max={999}
            value={series.issueCountTarget || 0}
            onChange={(e) => patchSeries({ issueCountTarget: parseInt(e.target.value, 10) || 0 })}
            className="w-32 px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          />
          <StructureHint total={series.issueCountTarget || 0} />
        </div>
      </Field>

      <Field compact label="Primary manuscript format (source of truth)">
        <div className="flex items-center gap-2">
          <select
            id="series-primary-manuscript"
            aria-label="Primary manuscript format"
            value={series.primaryManuscriptType || ''}
            onChange={async (e) => {
              const value = e.target.value || null;
              const prior = series.primaryManuscriptType ?? null;
              patchSeries({ primaryManuscriptType: value });
              const updated = await updatePipelineSeries(series.id, { primaryManuscriptType: value }, { silent: true })
                .catch((err) => { toast.error(err.message || 'Failed to set primary format'); return null; });
              if (updated) onSeriesUpdate?.(updated);
              else rollbackSeries(series.id, { primaryManuscriptType: value }, { primaryManuscriptType: prior });
            }}
            className="flex-1 px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          >
            <option value="">— Auto-detect —</option>
            <option value="comicScript">Comic</option>
            <option value="teleplay">Teleplay</option>
            <option value="prose">Prose</option>
          </select>
          <Link
            to={`/pipeline/series/${series.id}/manuscript`}
            className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline whitespace-nowrap"
            title="Open the full manuscript editor"
          >
            <NotebookPen size={12} /> Editor
          </Link>
        </div>
        <p className="text-[11px] text-gray-500 mt-1">
          The format you finalize first — the other two are generated from it. The manuscript editor opens this format by default.
        </p>
      </Field>

      <Field compact label="Premise (the bible — fed into every stage's prompt context)">
        <LimitedTextarea
          value={series.premise || ''}
          onChange={(e) => patchSeries({ premise: e.target.value })}
          rows={5}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          limit={PREMISE_MAX}
          placeholder="Longer free-form premise. World, tone, central conflict, hooks. Fed verbatim into every issue's stage prompts."
        />
      </Field>

      <Field compact label="Style notes (tonal / visual)">
        <LimitedTextarea
          value={series.styleNotes || ''}
          onChange={(e) => patchSeries({ styleNotes: e.target.value })}
          rows={3}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          limit={STYLE_NOTES_MAX}
          placeholder="moebius linework, washed sepia, slow zooms, ambient drones. Reused as the visual prefix for every image-gen call from this series."
        />
      </Field>

      {/* Keyed so discovered passages and an in-flight discovery stay with the
          series they were written for — the page stays mounted across a switch. */}
      <StyleGuideSection key={series.id} series={series} patchSeries={patchSeries} onFlushPending={onFlushPending} />

      <FactReferenceSection series={series} patchSeries={patchSeries} />

      <CharacterArcsSection series={series} patchSeries={patchSeries} />

      <div className="block">
        <div className="flex items-center justify-between mb-1">
          <label
            htmlFor="series-title-logo"
            className="block text-xs uppercase tracking-wider text-gray-500"
          >
            Title / logo design
          </label>
          <button
            type="button"
            onClick={handleGenerateLogo}
            disabled={generatingLogo}
            className="inline-flex items-center gap-1 px-2 py-1 rounded text-[11px] text-port-accent hover:bg-port-bg disabled:opacity-50"
            title="Design the masthead/logo with an LLM, using the series name + logline + style notes + universe influences"
          >
            {generatingLogo ? <Loader2 size={11} className="animate-spin" /> : <Sparkles size={11} />}
            {series.titleLogo ? 'Regenerate' : 'Design'}
          </button>
        </div>
        <LimitedTextarea
          id="series-title-logo"
          value={series.titleLogo || ''}
          onChange={(e) => patchSeries({ titleLogo: e.target.value })}
          rows={4}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          limit={SERIES_TITLE_LOGO_MAX}
          placeholder="A description of the series masthead — letterform, finish, color, motifs. Injected into every cover prompt and TV title screen. Click Design to generate from the bible + universe."
        />
        <p className="text-[11px] text-gray-500 mt-1">
          Generated once on series creation from a universe; edit freely. Used by issue covers, volume covers, and TV title screens.
        </p>
      </div>

      <Field compact label="Linked Universe">
        <div className="flex items-center gap-2">
          <select
            aria-label="Linked universe"
            value={series.universeId || ''}
            onChange={(e) => patchSeries({ universeId: e.target.value })}
            className="flex-1 px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          >
            {/* Legacy / imported series may still carry `universeId: null` —
                offer a sentinel option so the picker doesn't auto-snap them
                to whatever the first universe in the list happens to be. */}
            {!series.universeId ? <option value="">— Pick a universe —</option> : null}
            {sortByLabel(universes).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <Link
            to={series.universeId ? `/universes/${encodeURIComponent(series.universeId)}` : '/universes'}
            className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline whitespace-nowrap"
          >
            <Globe size={12} /> Open
          </Link>
        </div>
        {universesError ? (
          <ListLoadError what="universes" error={universesError} onRetry={universesRetry} className="mt-2" />
        ) : null}
      </Field>

      <Field compact label="Universe style override (this series only)">
        <div className="mb-2">
          <TabPills
            variant="pills"
            size="xs"
            tabs={STYLE_OVERRIDE_MODE_TABS}
            activeTab={series.stylePromptOverrideMode || STYLE_OVERRIDE_MODE_DEFAULT}
            onChange={(id) => {
              if (id === (series.stylePromptOverrideMode || STYLE_OVERRIDE_MODE_DEFAULT)) return;
              patchSeries({ stylePromptOverrideMode: id });
            }}
            ariaLabel="Universe style override mode"
            controlsIdPrefix="bible-style-override"
          />
        </div>
        <TabPanel prefix="bible-style-override" tabId={series.stylePromptOverrideMode || STYLE_OVERRIDE_MODE_DEFAULT} className="contents">
        <LimitedTextarea
          aria-label="Universe style override"
          value={series.stylePromptOverride || ''}
          onChange={(e) => patchSeries({ stylePromptOverride: e.target.value })}
          rows={2}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
          limit={STYLE_OVERRIDE_LIMIT}
          placeholder="moody noir lighting, high contrast monochrome. Composed with the universe's style for every image-gen call from this series."
        />
        <p className="text-[11px] text-gray-500 mt-1">
          <strong>Prepend</strong> (default) puts the override ahead of the universe's <em>stylePrompt</em>; <strong>Append</strong> trails it; <strong>Replace</strong> drops the universe style entirely. Leave the box blank to use the universe style verbatim.
        </p>
        </TabPanel>
      </Field>

      <Field compact label="Render backend (this series only)">
        {/* Per-record render pin (#3231 Phase 3) — this series' default image
            backend + model for storyboards, comic pages, and covers. */}
        <RecordRenderPinRow
          idPrefix={`series-render-pin-${series.id}`}
          label="Backend"
          imageMode={series.imageMode || null}
          imageModelId={series.imageModelId || null}
          onChange={async ({ imageMode, imageModelId }) => {
            // Persist immediately (the primaryManuscriptType pattern) — a
            // pipeline render from another page must see the pin without
            // requiring a Save on this one; the other two hosts of this row
            // (universe, sprite) also persist on change.
            const prior = { imageMode: series.imageMode ?? null, imageModelId: series.imageModelId ?? null };
            patchSeries({ imageMode, imageModelId });
            const updated = await updatePipelineSeries(series.id, { imageMode, imageModelId }, { silent: true })
              .catch((err) => { toast.error(err.message || 'Failed to save render pin'); return null; });
            if (updated) onSeriesUpdate?.(updated);
            else rollbackSeries(series.id, { imageMode, imageModelId }, prior);
            return !!updated;
          }}
          autoLabel="Auto (install / surface default)"
        />
        <p className="text-[11px] text-gray-500 mt-1">
          Pins this series' visual renders to one backend (and, for Codex/Agy, a model).
          Leave on Auto to follow Media Gen Settings.
        </p>
      </Field>

      <CatalogCastPanel refKind="series" refId={series.id} refLabel={series.name || 'this series'} />

      <div>
        <h3 className="text-xs uppercase tracking-wider text-gray-500 mb-2">Canon</h3>
        {series.universeId ? (
          // `#canon` scrolls to the embedded canon section (id="canon" on
          // UniverseCanonSection) so users land on the folded-in canon UI
          // instead of the bible at the top of the builder.
          <Link
            to={`/universes/${encodeURIComponent(series.universeId)}#canon`}
            className="block text-xs text-port-accent hover:underline"
          >
            Manage characters, places, and objects on the linked Universe →
          </Link>
        ) : (
          <p className="text-xs text-gray-600 italic">
            Link a universe above to author characters, places, and objects shared
            across this series' issues.
          </p>
        )}
      </div>
    </section>
  );
}

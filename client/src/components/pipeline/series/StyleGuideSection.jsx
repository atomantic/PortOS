import { useState } from 'react';
import { Loader2, Wand2, Check, X } from '../../icons';
import toast from '../../ui/Toast';
import { discoverSeriesVoice } from '../../../services/apiPipeline.js';
import VoiceExemplarEditor, { VOICE_EXEMPLARS_MAX } from '../../VoiceExemplarEditor';

// Style-guide option lists — mirror the enums in server/lib/styleGuide.js. Each
// select carries a blank ("—") option so a field can be left unset (null).
const STYLE_GUIDE_FIELDS = [
  { key: 'tense', label: 'Tense', options: [['past', 'Past'], ['present', 'Present']] },
  { key: 'povPerson', label: 'POV person', options: [['first', 'First person'], ['third-limited', 'Third — limited'], ['third-omniscient', 'Third — omniscient'], ['second', 'Second person']] },
  { key: 'targetAudience', label: 'Target audience', options: [['children', 'Children'], ['middle-grade', 'Middle-grade'], ['YA', 'YA'], ['adult', 'Adult']] },
  { key: 'contentRating', label: 'Content rating', options: [['G', 'G'], ['PG', 'PG'], ['PG-13', 'PG-13'], ['R', 'R'], ['custom', 'Custom']] },
  { key: 'profanity', label: 'Profanity', options: [['none', 'None'], ['mild', 'Mild'], ['moderate', 'Moderate'], ['strong', 'Strong']] },
];
// Voice exemplar cap — mirror STYLE_GUIDE_LIMITS in server/lib/styleGuide.js so
// the editor bounds match the server sanitizer (#2179). The passage/note caps
// live on the shared VoiceExemplarEditor.
const STYLE_GUIDE_EXEMPLARS_MAX = VOICE_EXEMPLARS_MAX;
// Tri-state boolean conventions rendered as —/Yes/No selects so "unset" stays
// distinct from "No" (matches the server's tri-state sanitizer).
const STYLE_GUIDE_TRISTATE = [
  { key: 'oxfordComma', label: 'Oxford comma' },
  { key: 'italicizeThoughts', label: 'Italicize thoughts' },
];

const parseToneList = (text) => text.split(',').map((t) => t.trim()).filter(Boolean);

// Merge helper: drop keys cleared to null/undefined/empty-array, then collapse
// an all-empty object to null so the style guide round-trips to null (matching
// the server's empty-collapse) instead of an object full of nulls.
function pruneEmpty(obj) {
  const out = { ...obj };
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (v == null || (Array.isArray(v) && v.length === 0)) delete out[k];
  }
  return Object.keys(out).length ? out : null;
}

// Tri-state boolean <-> select-value mapping for the convention toggles, so
// "unset" stays distinct from "No".
const TRISTATE_OPTIONS = [['yes', 'Yes'], ['no', 'No']];
const triValue = (v) => (v === true ? 'yes' : v === false ? 'no' : '');
const triParse = (v) => (v === 'yes' ? true : v === 'no' ? false : null);

// A blank-first labeled <select> — the single render path for every style-guide
// dropdown (enums, spelling, tri-state) so the markup + Tailwind classes live
// once.
function SgSelect({ id, label, value, options, onChange }) {
  return (
    <div className="block">
      <label htmlFor={id} className="block text-[11px] text-gray-500 mb-1">{label}</label>
      <select
        id={id}
        value={value}
        onChange={onChange}
        className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm"
      >
        <option value="">—</option>
        {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
    </div>
  );
}

// One discovered voice candidate (#2179) — a register-labeled trial passage the
// user can file into the exemplar or anti-exemplar list. Once filed, the buttons
// collapse to a confirmation so a second click can't silently duplicate the row.
function VoiceCandidateCard({ candidate, filedAs, onFileExemplar, onFileAntiExemplar }) {
  return (
    <div className="border border-port-border rounded p-2 bg-port-bg/50">
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="text-[11px] font-medium text-port-accent">{candidate.label || candidate.register}</span>
        {filedAs ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-port-success">
            <Check size={11} /> {filedAs === 'anti' ? 'Added as anti-exemplar' : 'Added as exemplar'}
          </span>
        ) : (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onFileExemplar}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded text-port-success hover:bg-port-success/10"
            >
              <Check size={11} /> Exemplar
            </button>
            <button
              type="button"
              onClick={onFileAntiExemplar}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded text-port-error hover:bg-port-error/10"
            >
              <X size={11} /> Anti
            </button>
          </div>
        )}
      </div>
      <p className="text-xs text-gray-300 whitespace-pre-wrap font-mono leading-snug max-h-40 overflow-y-auto">{candidate.passage}</p>
      {candidate.note && <p className="text-[11px] text-gray-500 mt-1 italic">{candidate.note}</p>}
    </div>
  );
}

// Per-series house style (#1303). Structured tense/POV/audience/rating/reading-
// level/tone/conventions, edited into local series state via patchSeries and
// persisted on Save (styleGuide is in ARC_FLUSH_FIELDS). Picking the blank
// option clears a field to null; the server collapses an all-empty guide to
// null. Each control is htmlFor/id paired for screen readers + click-to-focus.
export default function StyleGuideSection({ series, patchSeries, onFlushPending }) {
  const sg = series.styleGuide || {};
  const conv = sg.conventions || {};
  const setSG = (patch) => patchSeries({ styleGuide: pruneEmpty({ ...sg, ...patch }) });
  const setConv = (patch) => setSG({ conventions: pruneEmpty({ ...conv, ...patch }) });

  // The tone input keeps the raw text so typing a comma or space is not
  // trimmed away by the parse; it resyncs only when the stored tone no longer
  // matches what the draft parses to (initial load, Save response, reset).
  const storedTone = Array.isArray(sg.tone) ? sg.tone : [];
  const [toneDraft, setToneDraft] = useState(storedTone.join(', '));
  const [prevStoredTone, setPrevStoredTone] = useState(storedTone);
  if (prevStoredTone.join('\u0000') !== storedTone.join('\u0000')) {
    setPrevStoredTone(storedTone);
    if (parseToneList(toneDraft).join('\u0000') !== storedTone.join('\u0000')) setToneDraft(storedTone.join(', '));
  }

  const exemplars = Array.isArray(sg.voiceExemplars) ? sg.voiceExemplars : [];
  const antiExemplars = Array.isArray(sg.voiceAntiExemplars) ? sg.voiceAntiExemplars : [];
  const setExemplars = (next) => setSG({ voiceExemplars: next.length ? next : null });
  const setAntiExemplars = (next) => setSG({ voiceAntiExemplars: next.length ? next : null });

  // Voice discovery (#2179) — generate ~5 trial passages in distinct registers,
  // hold them locally, let the user file each one into exemplars / anti-exemplars.
  const [discovering, setDiscovering] = useState(false);
  const [candidates, setCandidates] = useState([]);
  // Track which candidate registers the user has already filed so a second click
  // doesn't silently duplicate a row (and the button reads "Added").
  const [filed, setFiled] = useState({});

  const runDiscover = async () => {
    // The server reads the series from disk — flush dirty premise/style edits so
    // the trial passages reflect what the user is actually looking at.
    if (onFlushPending && await onFlushPending() === null) return;
    setDiscovering(true);
    const result = await discoverSeriesVoice(series.id, {}, { silent: true }).catch((err) => {
      toast.error(err.message || 'Voice discovery failed — try again or pick a different provider.');
      return null;
    });
    setDiscovering(false);
    if (!result) return;
    setCandidates(Array.isArray(result.candidates) ? result.candidates : []);
    setFiled({});
    if (!result.candidates?.length) toast.error('No usable passages came back — try again.');
  };

  // Convert a discovery candidate to a `{ passage, note }` exemplar row. The note
  // records the register so a picked passage carries a self-describing gloss.
  const toEntry = (cand) => {
    const note = cand.note || (cand.label ? cand.label.toLowerCase() : '');
    return note ? { passage: cand.passage, note } : { passage: cand.passage };
  };
  const fileExemplar = (cand) => {
    if (exemplars.length >= STYLE_GUIDE_EXEMPLARS_MAX) {
      toast.error(`Voice exemplars are capped at ${STYLE_GUIDE_EXEMPLARS_MAX} — remove one first.`);
      return;
    }
    setExemplars([...exemplars, toEntry(cand)]);
    setFiled((f) => ({ ...f, [cand.register]: 'exemplar' }));
  };
  const fileAntiExemplar = (cand) => {
    if (antiExemplars.length >= STYLE_GUIDE_EXEMPLARS_MAX) {
      toast.error(`Anti-exemplars are capped at ${STYLE_GUIDE_EXEMPLARS_MAX} — remove one first.`);
      return;
    }
    setAntiExemplars([...antiExemplars, toEntry(cand)]);
    setFiled((f) => ({ ...f, [cand.register]: 'anti' }));
  };

  return (
    <div className="block">
      <h3 className="text-xs uppercase tracking-wider text-gray-500 mb-2">Style guide (house style)</h3>
      <p className="text-[11px] text-gray-500 mb-3 -mt-1">
        Structured tense / POV / audience / rating fed into generation and checked by the editorial conformance checks.
      </p>
      <div className="grid grid-cols-2 gap-2">
        {STYLE_GUIDE_FIELDS.map(({ key, label, options }) => (
          <SgSelect
            key={key}
            id={`sg-${key}`}
            label={label}
            value={sg[key] || ''}
            options={options}
            onChange={(e) => setSG({ [key]: e.target.value || null })}
          />
        ))}
        <div className="block">
          <label htmlFor="sg-readingLevel" className="block text-[11px] text-gray-500 mb-1">Reading level (grade)</label>
          <input
            id="sg-readingLevel"
            type="number"
            min={1}
            max={18}
            value={Number.isFinite(sg.readingLevel) ? sg.readingLevel : ''}
            onChange={(e) => {
              const n = parseInt(e.target.value, 10);
              setSG({ readingLevel: Number.isFinite(n) ? n : null });
            }}
            className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm"
          />
        </div>
      </div>

      <div className="mt-2">
        <label htmlFor="sg-tone" className="block text-[11px] text-gray-500 mb-1">Tone (comma-separated)</label>
        <input
          id="sg-tone"
          value={toneDraft}
          onChange={(e) => {
            setToneDraft(e.target.value);
            const tone = parseToneList(e.target.value);
            setSG({ tone: tone.length ? tone : null });
          }}
          onBlur={() => setToneDraft(parseToneList(toneDraft).join(', '))}
          placeholder="noir, hopeful, wry"
          className="w-full px-2 py-1.5 bg-port-bg border border-port-border rounded text-white text-sm"
        />
      </div>

      <div className="grid grid-cols-3 gap-2 mt-2">
        <SgSelect
          id="sg-spelling"
          label="Spelling"
          value={conv.spelling || ''}
          options={[['US', 'US'], ['UK', 'UK']]}
          onChange={(e) => setConv({ spelling: e.target.value || null })}
        />
        {STYLE_GUIDE_TRISTATE.map(({ key, label }) => (
          <SgSelect
            key={key}
            id={`sg-${key}`}
            label={label}
            value={triValue(conv[key])}
            options={TRISTATE_OPTIONS}
            onChange={(e) => setConv({ [key]: triParse(e.target.value) })}
          />
        ))}
      </div>

      <div className="mt-3 pt-3 border-t border-port-border/60">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-[11px] uppercase tracking-wider text-gray-500">Discover voice</h4>
            <p className="text-[11px] text-gray-500 -mt-0.5">Write the same scene beat in distinct registers, then file the one you like as an exemplar.</p>
          </div>
          <button
            type="button"
            onClick={runDiscover}
            disabled={discovering}
            className="shrink-0 inline-flex items-center gap-1.5 px-2 py-1 text-xs rounded border border-port-border text-port-accent hover:bg-port-accent/10 disabled:opacity-50"
          >
            {discovering ? <Loader2 size={12} className="animate-spin" /> : <Wand2 size={12} />}
            {discovering ? 'Writing…' : 'Discover voice'}
          </button>
        </div>
        {candidates.length > 0 && (
          <div className="mt-2 space-y-2">
            {candidates.map((cand) => (
              <VoiceCandidateCard
                key={cand.register}
                candidate={cand}
                filedAs={filed[cand.register]}
                onFileExemplar={() => fileExemplar(cand)}
                onFileAntiExemplar={() => fileAntiExemplar(cand)}
              />
            ))}
          </div>
        )}
      </div>

      <VoiceExemplarEditor
        idPrefix="sg-voice-exemplar"
        title="Voice exemplars (the tuning fork)"
        hint="1–3 short passages (~150–300 words) that nail the series' voice. Injected into every draft/revision prompt as “MATCH this voice”. A concrete anchor beats any adjective list."
        notePlaceholder="what this demonstrates (e.g. spare, close-psychic)"
        entries={exemplars}
        onChange={setExemplars}
      />

      <VoiceExemplarEditor
        idPrefix="sg-voice-anti"
        title="Anti-exemplars (never drift toward this)"
        hint="Passages in the wrong register, kept as negative examples. Injected as “NEVER drift toward this”."
        notePlaceholder="what's wrong (e.g. too ornate, wrong temperature)"
        entries={antiExemplars}
        onChange={setAntiExemplars}
      />
    </div>
  );
}

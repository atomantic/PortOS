import { useState } from 'react';
import {
  MessageSquareText,
  RefreshCw,
  GitCompareArrows,
  Check,
  AlertCircle
} from '../../icons';
import { compareSpokenWrittenStyle, getDigitalTwinTraits, updateDigitalTwinTraits } from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import useDraftExit from '../../../hooks/useDraftExit.js';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import TwinContextChip from '../TwinContextChip';
import { formatCount } from '../../../lib/formatters';
import { MAX_ANALYSIS_INPUT_CHARS, MAX_WRITING_SAMPLE_CHARS, joinWrittenSamples } from '../../../../../server/lib/digitalTwin/inputLimits.js';

const MIN_TRANSCRIPT = 100;

// Scale fields rendered as numbers; everything else is shown as free text.
const SCALE_FIELDS = [
  { key: 'formality', label: 'Formality', suffix: '/10' },
  { key: 'verbosity', label: 'Verbosity', suffix: '/10' },
  { key: 'directness', label: 'Directness', suffix: '/10' },
  { key: 'avgSentenceLength', label: 'Avg sentence', suffix: ' words' }
];

// What Apply stores. `scale` values are out of ten.
const PROFILE_FIELDS = [
  { key: 'formality', label: 'Formality', scale: true },
  { key: 'verbosity', label: 'Verbosity', scale: true },
  { key: 'emojiUsage', label: 'Emoji' },
  { key: 'preferredTone', label: 'Tone' }
];

/** Each suggested value, with the saved one that it replaces. `saved` is undefined when it could not be read. */
function SuggestedProfile({ suggested, saved }) {
  return (
    <>
      <ul aria-label="Suggested voice profile" className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-port-text mb-3">
        {PROFILE_FIELDS.filter(({ key }) => suggested[key] != null).map(({ key, label, scale }) => {
          const old = saved?.[key];
          const value = `${suggested[key]}${scale ? '/10' : ''}`;
          return (
            <li key={key} className="wrap-anywhere">
              <span className="text-port-text-muted">{label}:</span>{' '}
              {old == null ? value : old === suggested[key] ? `${value} (no change)` : `${old} → ${value}`}
            </li>
          );
        })}
      </ul>
      {saved === undefined && (
        <p className="mb-3 text-xs text-port-warning">The saved values could not be read, so this does not show what Apply replaces.</p>
      )}
    </>
  );
}

function ProfileCard({ title, profile, accent }) {
  if (!profile) return null;
  return (
    <div className="bg-port-bg rounded-lg border border-port-border p-4">
      <h3 className={`text-sm font-semibold mb-3 ${accent}`}>{title}</h3>
      <div className="grid grid-cols-2 gap-2 mb-3">
        {SCALE_FIELDS.map(({ key, label, suffix }) => (
          profile[key] != null && (
            <div key={key} className="flex items-baseline justify-between gap-2">
              <span className="text-xs text-gray-500">{label}</span>
              <span className="text-sm text-white font-medium">
                {profile[key]}{suffix}
              </span>
            </div>
          )
        ))}
      </div>
      {profile.fillerWords && (
        <p className="text-xs text-gray-400 mb-2">
          <span className="text-gray-500">Filler: </span>{profile.fillerWords}
        </p>
      )}
      {Array.isArray(profile.distinctiveMarkers) && profile.distinctiveMarkers.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {profile.distinctiveMarkers.map((m, i) => (
            <span key={i} className="text-xs px-2 py-0.5 rounded-full bg-port-border/60 text-gray-300">
              {m}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export default function VoiceStyleTab({ onRefresh }) {
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const [transcript, setTranscript] = useState('');
  const [written, setWritten] = useState('');
  const [comparing, setComparing] = useState(false);
  const [result, setResult] = useState(null);
  // The saved communication profile at the time of the comparison: what Apply replaces.
  const [savedProfile, setSavedProfile] = useState(null);
  const [applying, setApplying] = useState(false);
  const [applied, setApplied] = useState(false);

  const draft = useDraftExit(Boolean(result?.suggestedCommunicationProfile) && !applied);

  // Counted exactly as the server joins what it sends.
  const transcriptChars = transcript.trim().length;
  const writtenBody = written.trim();
  const writtenChars = writtenBody.length >= 10 ? joinWrittenSamples([writtenBody]).length : 0;
  const sampleOver = writtenBody.length > MAX_WRITING_SAMPLE_CHARS;
  const transcriptOver = transcriptChars > MAX_ANALYSIS_INPUT_CHARS;
  const writtenOver = sampleOver || writtenChars > MAX_ANALYSIS_INPUT_CHARS;
  const overLimit = transcriptOver || writtenOver;

  const handleCompare = async () => {
    if (transcript.trim().length < MIN_TRANSCRIPT) {
      toast.error(`Spoken transcript must be at least ${MIN_TRANSCRIPT} characters`);
      return;
    }

    setComparing(true);

    const payload = {
      spokenTranscript: transcript.trim(),
      ...pickedSelection(selection),
    };
    // Only send written samples when the user pasted some; otherwise the
    // server falls back to the twin's documents.
    if (written.trim().length >= 10) {
      payload.writtenSamples = [written.trim()];
    }

    const res = await compareSpokenWrittenStyle(payload, { silent: true })
      .catch((err) => ({ error: err.message }));

    if (res.error && res.rawResponse) {
      // The model replied but its output couldn't be parsed — surface the
      // unparseable-response notice inline instead of only a transient toast.
      setResult(res);
    } else if (res.error) {
      toast.error(res.error);
    } else {
      if (res.suggestedCommunicationProfile) {
        setSavedProfile(await getDigitalTwinTraits({ silent: true })
          .then(({ traits }) => traits?.communicationProfile ?? null, () => undefined));
      }
      setResult(res);
      setApplied(false);
      toast.success('Style comparison complete');
    }
    setComparing(false);
  };

  const handleApply = async () => {
    const suggested = result?.suggestedCommunicationProfile;
    if (!suggested || applied) return;

    setApplying(true);
    // Forward only the fields the communicationProfile schema accepts.
    const communicationProfile = {};
    PROFILE_FIELDS.forEach(({ key }) => {
      if (suggested[key] != null) communicationProfile[key] = suggested[key];
    });

    const res = await updateDigitalTwinTraits({ communicationProfile }, { silent: true })
      .catch((err) => ({ error: err.message }));

    if (res?.error) {
      toast.error(res.error);
    } else {
      setApplied(true);
      toast.success('Applied to communication profile');
      onRefresh?.();
    }
    setApplying(false);
  };

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Inputs */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-start gap-3 mb-4">
          <MessageSquareText className="w-6 h-6 shrink-0 text-port-accent" />
          <div>
            <h2 className="text-lg font-semibold text-port-text">Communication Style</h2>
            <p className="text-sm text-port-text-muted">
              Paste a spoken transcript and compare it against how you write.
              Surfaces the gap and suggests an updated communication profile.
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <DefaultModelRunsOn />

          <div>
            <label htmlFor="voice-transcript" className="block text-sm font-medium text-gray-300 mb-1">
              Spoken transcript
            </label>
            <textarea
              id="voice-transcript"
              value={transcript}
              onChange={(e) => setTranscript(e.target.value)}
              placeholder="Paste a transcript of yourself speaking — a voice memo transcription, a meeting/podcast transcript, dictated notes..."
              rows={7}
              className="w-full px-4 py-3 bg-port-bg border border-port-border rounded-lg text-white resize-y focus:outline-hidden focus:border-port-accent placeholder-gray-600"
              disabled={comparing}
            />
            <span className={`text-xs ${transcriptOver ? 'text-port-error' : 'text-gray-500'}`}>
              {formatCount(transcriptChars)} / {formatCount(MAX_ANALYSIS_INPUT_CHARS)} characters {transcript.length > 0 && transcript.length < MIN_TRANSCRIPT && `(need ${MIN_TRANSCRIPT}+)`}{transcriptOver && ' (over the limit: shorten it)'}
            </span>
          </div>

          <div>
            <label htmlFor="voice-written" className="block text-sm font-medium text-gray-300 mb-1">
              Written sample <span className="text-gray-500 font-normal">(optional)</span>
            </label>
            <textarea
              id="voice-written"
              value={written}
              onChange={(e) => setWritten(e.target.value)}
              placeholder="Optionally paste a sample of your writing. Leave blank to compare against your existing Digital Twin documents."
              rows={5}
              className="w-full px-4 py-3 bg-port-bg border border-port-border rounded-lg text-white resize-y focus:outline-hidden focus:border-port-accent placeholder-gray-600"
              disabled={comparing}
            />
            {writtenOver && (
              <span className="text-xs text-port-error">
                {sampleOver
                  ? `${formatCount(writtenBody.length)} / ${formatCount(MAX_WRITING_SAMPLE_CHARS)} characters`
                  : `${formatCount(writtenChars)} / ${formatCount(MAX_ANALYSIS_INPUT_CHARS)} characters`} (over the limit: shorten it)
              </span>
            )}
          </div>

          <div className="flex justify-end">
            <button
              onClick={() => draft.leave(handleCompare)}
              disabled={comparing || overLimit || transcript.trim().length < MIN_TRANSCRIPT}
              className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
            >
              {comparing ? (
                <><RefreshCw size={18} className="animate-spin" /> Comparing...</>
              ) : (
                <><GitCompareArrows size={18} /> Compare</>
              )}
            </button>
          </div>
        </div>
      </div>

      <UnsavedChangesConfirm
        guard={draft.exit}
        when={!applying}
        question="Discard the suggested voice profile that you did not apply?"
        cancelText="Keep it"
        label="Discard the suggested voice profile"
        onDiscard={draft.discard}
        variant="box"
      />

      {/* Results */}
      {result && (
        <div className="bg-port-card rounded-lg border border-port-success/30 p-6 space-y-5">
          <div className="flex items-center gap-3">
            <GitCompareArrows className="w-6 h-6 text-port-success" />
            <h2 className="text-lg font-semibold text-white">Comparison</h2>
            {result.writtenSource === 'documents' && (
              <span className="text-xs text-gray-500">(written style from your documents)</span>
            )}
            <TwinContextChip context={result.context} />
          </div>

          {result.summary && (
            <p className="text-sm text-gray-300">{result.summary}</p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <ProfileCard title="Spoken" profile={result.spokenProfile} accent="text-port-accent" />
            <ProfileCard title="Written" profile={result.writtenProfile} accent="text-pink-400" />
          </div>

          {Array.isArray(result.differences) && result.differences.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold text-white mb-2">Key differences</h3>
              <div className="space-y-2">
                {result.differences.map((d, i) => (
                  <div key={i} className="bg-port-bg rounded-lg border border-port-border p-3">
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-sm font-medium text-white capitalize">
                        {String(d.dimension || '').replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs mb-1">
                      <span className="text-gray-400"><span className="text-port-accent">Spoken:</span> {d.spoken}</span>
                      <span className="text-gray-400"><span className="text-pink-400">Written:</span> {d.written}</span>
                    </div>
                    {d.note && <p className="text-xs text-gray-500">{d.note}</p>}
                  </div>
                ))}
              </div>
            </div>
          )}

          {result.suggestedCommunicationProfile && (
            <div className="bg-port-bg rounded-lg border border-port-accent/30 p-4">
              <h3 className="text-sm font-semibold text-white mb-2">Suggested voice profile</h3>
              <SuggestedProfile suggested={result.suggestedCommunicationProfile} saved={savedProfile} />
              {/* aria-disabled: the press leaves nothing to do, and `disabled` would drop the keyboard focus. */}
              <button
                onClick={handleApply}
                disabled={applying}
                aria-disabled={applied || undefined}
                className="port-btn port-btn-primary flex gap-2 min-h-[44px]"
              >
                {applied ? (
                  <><Check size={16} /> Applied</>
                ) : applying ? (
                  <><RefreshCw size={16} className="animate-spin" /> Applying...</>
                ) : (
                  'Apply to communication profile'
                )}
              </button>
            </div>
          )}

          {result.rawResponse && !result.summary && (
            <div role="alert" className="flex items-center gap-3 text-sm text-gray-400">
              <AlertCircle size={16} className="text-port-warning" />
              The model response could not be parsed as structured data.
            </div>
          )}
        </div>
      )}
    </div>
  );
}

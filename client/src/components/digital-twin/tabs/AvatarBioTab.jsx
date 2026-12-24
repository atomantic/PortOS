import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import useMounted from '../../../hooks/useMounted';
import {
  UserRound,
  Mic,
  BookOpen,
  Copy,
  Check,
  Sparkles,
  RefreshCw,
  AlertCircle
} from '../../icons';
import TwinContextChip from '../TwinContextChip';
import { getAvatarBio, polishAvatarBio } from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import { formatCount } from '../../../lib/formatters';
import ListLoadError from '../../ui/ListLoadError';
import BrailleSpinner from '../../BrailleSpinner';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import useCopied from '../../../hooks/useCopied';
import useDraftExit from '../../../hooks/useDraftExit.js';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';

const LENGTHS = [
  { id: 'blurb', label: 'Blurb', hint: 'One tight paragraph per section' },
  { id: 'persona', label: 'Persona', hint: 'Balanced, avatar-ready' },
  { id: 'knowledge', label: 'Knowledge', hint: 'Fuller detail per section' }
];

const SECTION_META = [
  { key: 'whoIAm', title: 'Who I Am', icon: UserRound, accent: 'text-pink-400' },
  { key: 'howISpeak', title: 'How I Speak', icon: Mic, accent: 'text-port-accent' },
  { key: 'whatIKnow', title: 'What I Know', icon: BookOpen, accent: 'text-emerald-400' }
];

function CopyButton({ getText, label = 'Copy', ariaLabel, disabled = false, onCopied }) {
  const [copied, copy] = useCopied();
  // The success toast is what announces the copy, so no separate live region.
  const onCopy = async () => { if (await copy(getText(), true, 'Copied to clipboard')) onCopied?.(); };
  return (
    <button
      onClick={onCopy}
      disabled={disabled}
      className="flex items-center gap-1.5 px-2.5 py-1.5 min-h-[36px] text-xs text-gray-400 hover:text-white rounded-md border border-port-border hover:border-gray-500 transition-colors disabled:cursor-not-allowed"
      title={label}
      aria-label={ariaLabel}
    >
      {copied ? <Check size={14} className="text-port-success" /> : <Copy size={14} />}
      {copied ? 'Copied' : label}
    </button>
  );
}

export default function AvatarBioTab() {
  const navigate = useNavigate();
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const [length, setLength] = useState('persona');
  const [bio, setBio] = useState(null);
  const [bioError, setBioError] = useState(null);
  const [loading, setLoading] = useState(true);

  const [polishing, setPolishing] = useState(false);
  const [polished, setPolished] = useState(null);
  const [polishedCopied, setPolishedCopied] = useState(false);
  const [unreadable, setUnreadable] = useState(false);
  // The refined text is on this page only, until the user copies it.
  const draft = useDraftExit(Boolean(polished) && !polishedCopied);

  // Each length change starts a new generation. A slow in-flight load or refine
  // from a prior length bails on the generation check so its result can't
  // overwrite the current selection (leaving `polished`/`bio` mismatched with
  // the visible draft). `mountedRef` (via useMounted, which resets to true on
  // mount so StrictMode's mount→cleanup→remount doesn't strand it false) stops a
  // late resolution writing after unmount.
  const genRef = useRef(0);
  const mountedRef = useMounted();

  const loadBio = useCallback(async (len, gen) => {
    setLoading(true);
    // The deterministic build owns its own error UI here; silence the helper toast.
    const outcome = await getAvatarBio(len, { silent: true }).then(
      (data) => ({ data }),
      (err) => ({ err })
    );
    if (!mountedRef.current || gen !== genRef.current) return; // superseded by a newer length
    if (outcome.err) {
      setBio(null);
      setBioError(outcome.err);
    } else {
      setBio(outcome.data);
      setBioError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    // New generation: reset the polish panel and reload the draft for this length.
    const gen = ++genRef.current;
    setPolished(null);
    setUnreadable(false);
    setPolishing(false);
    loadBio(length, gen);
  }, [length, loadBio]);

  const handlePolish = async () => {
    const gen = genRef.current;
    setPolishing(true);
    setUnreadable(false);
    const res = await polishAvatarBio({ length, ...pickedSelection(selection) }, { silent: true })
      .catch((err) => ({ error: err.message }));

    if (!mountedRef.current || gen !== genRef.current) return; // length changed mid-refine — drop stale result
    if (res?.error && res.rawResponse) {
      setUnreadable(true);
    } else if (res?.error) {
      toast.error(res.error);
    } else {
      setPolished(res);
      setPolishedCopied(false);
      toast.success('Avatar bio refined');
    }
    setPolishing(false);
  };

  // Another length keeps the buttons and the old draft on screen, dimmed, until the new one arrives.
  if (loading && !bio && !bioError) {
    return (
      <div className="flex items-center justify-center h-64">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Intro */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-start gap-3 mb-4">
          <UserRound className="w-6 h-6 text-pink-500 shrink-0 mt-0.5" />
          <div>
            <h2 className="text-lg font-semibold text-white">Live Avatar Bio</h2>
            <p className="text-sm text-gray-400">
              A concise, copy-ready persona for live-avatar platforms (HeyGen, Tavus, Simli,
              ElevenLabs agents). Assembled from your Digital Twin — no AI call needed. Optionally
              refine it into first-person prose with a provider.
            </p>
          </div>
        </div>

        {/* Length selector */}
        <div className="flex flex-wrap items-center gap-2">
          {LENGTHS.map(({ id, label, hint }) => (
            <button
              key={id}
              onClick={() => { if (id !== length) draft.leave(() => setLength(id)); }}
              aria-pressed={length === id}
              title={hint}
              className={`px-3 py-1.5 min-h-[36px] rounded-md text-sm border transition-colors ${
                length === id
                  ? 'border-port-accent bg-port-accent/10 text-port-accent'
                  : 'border-port-border text-gray-400 hover:border-gray-500 hover:text-white'
              }`}
            >
              {label}
            </button>
          ))}
          {bio && !loading && (
            <span className="text-xs text-gray-500 ml-auto">~{formatCount(bio.tokenEstimate)} tokens</span>
          )}
        </div>
      </div>

      {/* Voice-traits nudge */}
      {bio && !bio.hasVoiceTraits && (
        <div className="bg-port-warning/10 border border-port-warning/30 rounded-lg p-4 flex items-start gap-3">
          <AlertCircle className="w-5 h-5 text-port-warning shrink-0 mt-0.5" />
          <div className="text-sm text-gray-300">
            <p className="font-medium text-white mb-1">Voice profile not yet captured</p>
            <p className="mb-2">
              The <span className="text-white">How I Speak</span> section is qualitative only. For an avatar,
              cadence and verbal markers matter — generate a numeric voice profile to enrich it.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                onClick={() => navigate('/digital-twin/overview')}
                className="px-3 py-1.5 min-h-[36px] text-xs rounded-md border border-port-border hover:border-gray-500 text-gray-300 hover:text-white"
              >
                Analyze Personality
              </button>
              <button
                onClick={() => navigate('/digital-twin/voice')}
                className="px-3 py-1.5 min-h-[36px] text-xs rounded-md border border-port-border hover:border-gray-500 text-gray-300 hover:text-white"
              >
                Compare Voice & Style
              </button>
            </div>
          </div>
        </div>
      )}

      {bioError && !bio && (
        <ListLoadError what="avatar bio draft" error={bioError} onRetry={() => loadBio(length, ++genRef.current)} retrying={loading} />
      )}

      {/* Section cards */}
      {bio && (
        <div aria-busy={loading} className={`space-y-4 ${loading ? 'opacity-50' : ''}`}>
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-gray-400 uppercase tracking-wide">Draft</h3>
            <CopyButton getText={() => bio.combined} label="Copy all" disabled={loading} />
          </div>

          {SECTION_META.map(({ key, title, icon: Icon, accent }) => (
            <div key={key} className="bg-port-card rounded-lg border border-port-border p-5">
              <div className="flex items-center justify-between mb-3">
                <h4 className={`flex items-center gap-2 text-sm font-semibold ${accent}`}>
                  <Icon size={16} /> {title}
                </h4>
                <CopyButton ariaLabel={`Copy ${title}`} getText={() => bio.sections[key]} disabled={loading} />
              </div>
              <p className="text-sm text-gray-300 whitespace-pre-wrap leading-relaxed">
                {bio.sections[key]}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* AI polish */}
      <div className="bg-port-card rounded-lg border border-port-border p-6 space-y-4">
        <div className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-port-accent" />
          <h3 className="text-base font-semibold text-white">Refine with AI (optional)</h3>
        </div>
        <p className="text-sm text-gray-400">
          Rewrite the draft into natural first-person prose. Only facts from your twin are used —
          nothing is invented.
        </p>

        <DefaultModelRunsOn />

        <div className="flex justify-end">
          <button
            onClick={() => draft.leave(handlePolish)}
            disabled={polishing}
            className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
          >
            {polishing ? (
              <><RefreshCw size={18} className="animate-spin" /> Refining...</>
            ) : (
              <><Sparkles size={18} /> Refine with AI</>
            )}
          </button>
        </div>

        <UnsavedChangesConfirm
          guard={draft.exit}
          question="Discard the refined bio that you did not copy?"
          cancelText="Keep it"
          label="Discard the refined bio"
          onDiscard={draft.discard}
          variant="box"
        />

        {polished && (
          <div className="bg-port-bg rounded-lg border border-port-success/30 p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-sm font-semibold text-port-success">Refined bio</h4>
              <div className="flex items-center gap-3">
                <TwinContextChip context={polished.context} />
                <span className="text-xs text-gray-500">~{formatCount(polished.tokenEstimate)} tokens</span>
                <CopyButton ariaLabel="Copy the refined bio" getText={() => polished.content} onCopied={() => setPolishedCopied(true)} />
              </div>
            </div>
            <pre className="text-sm text-gray-300 whitespace-pre-wrap break-words font-sans leading-relaxed">
              {polished.content}
            </pre>
          </div>
        )}

        {unreadable && (
          <div role="alert" className="flex items-center gap-3 text-sm text-gray-400">
            <AlertCircle size={16} className="text-port-warning" />
            The model response could not be parsed as an avatar bio.
          </div>
        )}
      </div>
    </div>
  );
}

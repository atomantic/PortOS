// The code studio in a drawer, writing a cue in PortOS Synth or SuperCollider. A saved take comes back as a Film take.
import { useId, useRef, useState } from 'react';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { formatCount } from '../../../lib/formatters.js';
import { createTrack } from '../../../services/apiTracks.js';
import Drawer from '../../Drawer.jsx';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import CodePanel from '../../music/CodePanel';

const BRIEF_MAX = 4000;
// The studio's other languages save library audio like any track.
const ORIGINS = { synth: 'synth', supercollider: 'supercollider' };

// Opening the drawer starts nothing: Write, Play, Render and Save are the studio's own buttons.
export default function FilmCodeSource({ workId, title, target, shot, language, onTake, onClose }) {
  const id = useId();
  const [brief, setBrief] = useState(shot?.sound ?? '');
  const selection = defaultModelSelection(useDefaultModel());
  const languageRef = useRef(language);
  const name = `${title} · ${target.label}`.slice(0, 120);
  return (
    <Drawer open onClose={onClose} size="xl" title="Write this cue as code" subtitle={target.label} closeLabel="Close code studio" closeOnBackdrop={false}>
      <div className="space-y-3">
        <p className="text-sm text-port-text-muted">
          {shot ? `Shot ${shot.sceneId}. ` : ''}{target.lengthSec ? `The cue plays for ${formatCount(target.lengthSec, { maximumFractionDigits: 1 })} s, so record at least that. ` : ''}
          Save a take to hear it against the picture. Nothing plays or renders until you press its button.
        </p>
        <label htmlFor={id} className="block text-sm">Cue brief (sent to the coding model when you press Write)</label>
        <LimitedTextarea id={id} rows={3} className="w-full rounded border border-port-border bg-port-bg px-2 py-1" value={brief} limit={BRIEF_MAX} onChange={(event) => setBrief(event.target.value)} />
        <CodePanel
          draftKey={`film:${workId}:${target.key ?? `new-${target.role}`}`}
          storageKey={`portos.film.cueCode.${language}`}
          initialLanguage={language}
          onLanguageChange={(next) => { languageRef.current = next; }}
          resolveTrackId={async () => (await createTrack({ title: name }, { silent: true }))?.id}
          description={brief}
          briefOverLimit={isTextOverLimit(brief, BRIEF_MAX)}
          title={name}
          providerId={selection.providerId}
          model={selection.model}
          effort={selection.effort}
          providerPicker={<DefaultModelRunsOn />}
          onRendered={(track) => onTake({ filename: track.audioFilename, label: track.title || name,
            origin: ORIGINS[languageRef.current] ?? 'library', ...(track.durationSec ? { durationSec: track.durationSec } : {}) })}
        />
      </div>
    </Drawer>
  );
}

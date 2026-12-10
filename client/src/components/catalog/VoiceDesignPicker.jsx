import Drawer from '../Drawer';
import { Link } from '../../lib/router/index.js';
import VoiceDesignList, { voiceDesignButton } from './VoiceDesignList';

export default function VoiceDesignPicker({ open, onClose, onSelect }) {
  return <Drawer open={open} onClose={onClose} title="Choose a voice design">
    {open && <div className="space-y-4 p-4">
      <p className="text-sm text-port-text-muted">Copies the design into this character’s voice canon as a candidate. It does not change the speaking voice or follow future library edits.</p>
      <Link to="/catalog/voices" className="text-sm text-port-accent underline">Manage voice designs</Link>
      <VoiceDesignList renderRow={item => <div className="rounded border border-port-border p-3 space-y-2">
        <strong className="block break-words">{item.label}</strong>
        <p className="text-sm break-words whitespace-pre-wrap">{item.description}</p>
        <button type="button" onClick={() => onSelect(item)} className={voiceDesignButton}>Use {item.label}</button>
      </div>} />
    </div>}
  </Drawer>;
}

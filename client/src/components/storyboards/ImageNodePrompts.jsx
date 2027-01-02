import SentPromptPanel from '../media/SentPromptPanel';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { previewStoryboardPanelNode } from '../../services/apiStoryboards.js';
import { RECIPE_LIMITS } from '../../../../server/lib/storyboard/storyboardRecipe.js';
import ImageStrip from './ImageStrip';

const fetchNext = ({ boardId, panelId, nodeId }, options) => previewStoryboardPanelNode(boardId, panelId, nodeId, options);

// A reference is only left out for the limit once every slot is used, so the
// number sent is the limit that applied.
function limitText(sentCount) {
  if (!sentCount) return 'Not sent: this model takes no input picture';
  if (sentCount >= RECIPE_LIMITS.images) return `Not sent: PortOS sends at most ${RECIPE_LIMITS.images} with one frame`;
  return `Not sent: this model takes at most ${sentCount}`;
}

/** One image prompt under its label: the exact text, the references beside it, and each one left out with the reason. */
function ImagePromptRecord({ label, referencesLabel, asWrittenText, shot, record }) {
  const { sentRefs = [], skippedRefs = [] } = record;
  const overLimit = skippedRefs.filter((ref) => ref.reason === 'limit');
  const missing = skippedRefs.filter((ref) => ref.reason === 'missing');
  return (
    <>
      <SentPromptPanel prompt={shot} sentPrompt={record.sentPrompt} sentNegativePrompt={record.sentNegativePrompt} additions={record.promptAdditions || []} asWrittenText={asWrittenText} />
      {sentRefs.length > 0 && (
        <div>
          <p className="mb-0.5 text-port-text-muted">{referencesLabel}</p>
          <ImageStrip label={`${label}: ${referencesLabel}`} images={sentRefs} />
        </div>
      )}
      {overLimit.length > 0 && (
        <div>
          <p className="mb-0.5 text-port-warning">{limitText(sentRefs.length)}</p>
          <ImageStrip label={`${label}: references not sent`} images={overLimit} />
        </div>
      )}
      {missing.length > 0 && (
        <p className="break-words text-port-warning">Not sent, the file is missing: {missing.map((ref) => ref.label || ref.image).join(', ')}</p>
      )}
    </>
  );
}

function PromptSection({ label, children }) {
  return (
    <section aria-label={label} className="space-y-2 border-t border-port-border pt-2 text-xs">
      <h4 className="font-medium text-port-text">{label}</h4>
      {children}
    </section>
  );
}

/**
 * An image node's prompts for one panel. "Next" is the server's preview of the
 * next run, built by the code that queues it and read again after every board
 * change; "Last sent" is what the last run sent. `shot` is the text wired into
 * the node's Prompt, and `writer` the prompt enhancer it comes from, if any.
 */
export default function ImageNodePrompts({ board, panel, node, shot, writer = null, state }) {
  const ready = Boolean(shot.trim());
  const { preview, error } = useModelInputPreview(fetchNext, { boardId: board.id, panelId: panel.id, nodeId: node.id }, {
    enabled: ready, revision: board.updatedAt, retainOnContextChange: true,
  });
  return (
    <>
      {ready && (
        <PromptSection label="Next">
          {writer && <p className="text-port-text-muted">Draw panel runs {writer.title} first, so its new words replace the shot in this prompt.</p>}
          {error && <p role="alert" className="text-port-warning">{error}</p>}
          {!error && !preview && <p className="text-port-text-muted">Loading the next prompt…</p>}
          {preview && <ImagePromptRecord label="Next" referencesLabel="References to send" asWrittenText="Will be sent to the model exactly as written." shot={shot} record={preview} />}
        </PromptSection>
      )}
      {state.sentPrompt && (
        <PromptSection label="Last sent">
          <ImagePromptRecord label="Last sent" referencesLabel="References sent" shot={shot} record={state} />
        </PromptSection>
      )}
    </>
  );
}

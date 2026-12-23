import HouseRulesToggle, { withoutHouseRules } from './HouseRulesToggle.jsx';
import SentPromptPanel from './SentPromptPanel';
import ModelReferenceImages from './ModelReferenceImages';

/**
 * What Generate will send (#11317): the server's preview, built by the same
 * code as the render, shown under a form's prompt box. The box above keeps only
 * the user's words; a refusal the render would give shows here instead.
 * `houseRules` (`{ on, onChange }`) is this render's own switch for them, shown in place of their chip.
 */
export default function ModelInputPreview({ houseRules = null, ...props }) {
  return (
    <>
      <ModelInput {...props} chips={houseRules ? withoutHouseRules : undefined} />
      {houseRules && <HouseRulesToggle {...houseRules} additions={props.preview?.preview?.promptAdditions ?? null} refused={Boolean(props.preview?.error)} />}
    </>
  );
}

function ModelInput({ chips = (additions) => additions, preview, prompt, onOpenPreview, onToggleLikeness, referencesIntro = null, alwaysShowFull = false, initiallyExpanded = false }) {
  if (preview?.error) return <p role="alert" className="text-xs text-port-warning">{preview.error}</p>;
  const sent = preview?.preview;
  if (!sent) return null;
  return (
    <div className="text-xs space-y-3">
      <ModelReferenceImages images={sent.referenceImages} editBase={sent.editBase} onOpenPreview={onOpenPreview} onToggleLikeness={onToggleLikeness} intro={referencesIntro}
        inputProvenance={sent.remote ? 'peer-requested' : sent.referenceInputProvenance} />
      {!!sent.loraAdapters?.length && (
        <section aria-label="LoRA adapters" className="space-y-1">
          <h3 className="font-semibold text-port-text">LoRA adapters</h3>
          <ul className="space-y-1 text-port-text-muted">
            {sent.loraAdapters.map((adapter, index) => (
              <li key={`${adapter.filename}:${index}`} className="break-words">
                {adapter.filename} · strength {adapter.scale} · {adapter.source}
              </li>
            ))}
          </ul>
        </section>
      )}
      {!!sent.inputFindings?.length && (
        <section aria-label="Prompt references" role="alert" className="space-y-1 text-port-warning">
          {sent.inputFindings.map((finding) => (
            <div key={finding.token}>
              <p className="font-semibold">{finding.token} names an image this request does not send.</p>
              <ol className="list-decimal pl-5 text-port-text-muted">
                {finding.inputs.map((input) => <li key={input.name}>{input.name} · {input.role} · {input.label}</li>)}
              </ol>
              {!finding.inputs.length && <p className="text-port-text-muted">No images are sent with this request.</p>}
            </div>
          ))}
        </section>
      )}
      <SentPromptPanel
        prompt={prompt}
        sentPrompt={sent.sentPrompt}
        sentNegativePrompt={sent.sentNegativePrompt}
        additions={chips(sent.promptAdditions || [])}
        segmentPrompts={sent.segmentPrompts}
        alwaysShowFull={alwaysShowFull}
        initiallyExpanded={initiallyExpanded}
        asWrittenText="Sent to the model as written."
      />
    </div>
  );
}

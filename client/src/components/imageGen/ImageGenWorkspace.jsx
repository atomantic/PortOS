import { useId, useState } from 'react';
import ImageGenStyleComparison from './ImageGenStyleComparison';
import ImageGenFormEditor from './ImageGenFormEditor';
import ImageGenPreview from './ImageGenPreview';

export default function ImageGenWorkspace({ form, backend, generation, onSendToVideo }) {
  const [comparing, setComparing] = useState(false);
  const comparisonId = useId();
  const closeComparison = () => setComparing(false);
  return (
    <>
      <form onSubmit={generation.handleGenerate} className="grid min-w-0 max-w-full grid-cols-1 gap-4 lg:grid-cols-[3fr_2fr]">
        <ImageGenFormEditor form={form} backend={backend} generation={generation}
          styleComparison={{ open: comparing, id: comparisonId, toggle: () => setComparing(!comparing) }} />
        <ImageGenPreview generation={generation} onSendToVideo={onSendToVideo} />
      </form>
      {comparing && (
        <ImageGenStyleComparison
          id={comparisonId}
          block={form.derived.comparisonBlock}
          buildPlan={generation.buildStyleComparison}
          submitImage={generation.submitImage}
          onClose={closeComparison}
        />
      )}
    </>
  );
}

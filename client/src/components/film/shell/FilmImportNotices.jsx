// Warnings a Film bundle import leaves on the open film: retained media, unverified bindings, and source metadata to review.
export default function FilmImportNotices({ filmBundle: bundle }) {
  return (
    <>
      {bundle?.catalogReport?.some(item => item.referenceMismatch || item.metadataMismatch) && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Imported reference media is retained. Catalog details or reference images differ or could not be verified; review them before rerendering.
        </p>
      )}
      {bundle?.voiceBindings?.length > 0 && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Imported voice bindings have not been verified on this installation. Voice models and recordings are not included; review these before generating speech:{' '}
          {bundle.voiceBindings.map(binding => {
            const character = bundle.sourceBibles?.characters?.find(item => item.id === binding.characterId);
            return `${character?.name ? `${character.name}: ` : ''}${binding.voiceId}`;
          }).join(', ')}.
        </p>
      )}
      {bundle?.sourceVideoHistory?.length > 0 && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          Collection videos have new local playback entries. Their original history and external links are retained as source metadata.
        </p>
      )}
      {(bundle?.sourceCollection?.universeId || bundle?.sourceCollection?.seriesId || bundle?.sourceCollection?.primaryInstanceId) && (
        <p role="status" className="shrink-0 px-3 py-1 text-xs text-port-warning">
          The source collection’s external owner or machine link was retained as metadata and needs review.
        </p>
      )}
    </>
  );
}

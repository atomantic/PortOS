/** Owner identity scopes jobs across domains, independent of adapter object identity. */
export const filmOwnerKey = (owner) => JSON.stringify([owner.kind, owner.id]);

/** Imported source is retained for inspection, never executed automatically. */
export async function requireExecutableFilmSource(owner) {
  const record = await owner.readRecord();
  if (record?.importedCodeInert === true) {
    const { blenderRefusal } = await import('./workspace.js');
    throw blenderRefusal('Imported film source is inert and cannot be executed on this installation', 'FILM_IMPORTED_SOURCE_INERT', 409);
  }
  return record;
}

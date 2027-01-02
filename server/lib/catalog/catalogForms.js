/** A catalog record's age forms as `{ id, label }` choices. Pure: the client imports it too. */
export const catalogFormOptions = (record) => (Array.isArray(record?.payload?.forms) ? record.payload.forms : [])
  .filter((f) => f?.id).map((f) => ({ id: f.id, label: f.label || f.age || f.id }));

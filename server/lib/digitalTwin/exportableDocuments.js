/** Which Digital Twin documents an export can hold, shared by the export service and the Export tab. */

// The behavioral test suite checks the twin and is not part of it.
export const isExportableDocument = (doc) => doc.category !== 'behavioral';

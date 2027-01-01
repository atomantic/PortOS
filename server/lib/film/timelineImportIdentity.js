// Reserved local-only work ID namespace, distinct from normal UUID work IDs.
// Timeline lanes aren't included in Writers Room federation or portable film bundles.
export const isTimelineImportWorkId = id => typeof id === 'string' && /^wr-work-f11e-[0-9a-f]{64}$/i.test(id);

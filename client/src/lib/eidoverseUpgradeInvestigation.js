/** Shared read-only CoS investigation for a blocked Eidoverse save upgrade. */

export const isEidoverseSaveCheckFailure = (code, steps = []) => (
  ['EIDOVERSE_WORLD_UPGRADE_REQUIRED', 'EIDOVERSE_WORLD_CHECK_FAILED'].includes(code)
  || steps.some(({ step, status }) => step === 'eidoverse-world-check' && status === 'failed')
);

export const eidoverseUpgradeInvestigation = appId => ({
  app: appId,
  label: 'Resolve with agent',
  description: `Prepare safe Eidoverse world migration for application ${appId}`,
  prompt: [
    'The managed Eidoverse update stopped at its world save preflight. Inspect the latest managed Update result for this app, including the eidoverse-world-check blocker and target commit. Independently recheck the selection, save markers and deployment target.',
    'Read the PortOS guide docs/features/eidoverse.md#updating-eidoverse-with-older-world-saves and review the exact target importer before running it. Use only a private scratch copy on this machine, preserve the original, and report any unparsed entries, asset or permission differences, missing account binding, and required writer fence. A scratch report cannot approve a conversion.',
    'Prepare the safest complete next step for the operator. Do not edit or move live saves, change ownership, enroll an agent, copy custody secrets, deploy, or stop a service without explicit approval. Do not bypass or silence the update guard.',
  ].join(' '),
});

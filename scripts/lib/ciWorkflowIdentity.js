// Shared identity only. Keep this side-effect-free so server consumers do not
// load the CI base-SHA entry point or its checkout-local Git subprocesses.
// Runs listed under this file exclude calls recorded under release.yml.
export const CI_WORKFLOW_FILE = 'ci.yml';

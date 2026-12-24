/**
 * Eidoverse Worlds source repository: the default URL, GitHub URL normalizer, and checkout paths.
 *
 * A leaf so `services/instanceFeatures.js` and `services/dataManager.js` can resolve the
 * configured source and checkout paths without pulling in the `services/eidoverse/eidoverse.js` install graph.
 */
import { join } from 'node:path';
import { ServerError } from '../errorHandler.js';
import { PATHS } from '../fileUtils.js';
import { parseGitHubUrl } from '../repoUrl.js';

export const DEFAULT_EIDOVERSE_WORLDS_REPO = 'https://github.com/atomantic/eidoverse-worlds';

export function normalizeEidoverseWorldsRepo(worldsRepoUrl) {
  const parsed = parseGitHubUrl(worldsRepoUrl);
  if (!parsed) {
    throw new ServerError('Choose a valid GitHub repository for Eidoverse Worlds.', {
      status: 400,
      code: 'EIDOVERSE_REPO_INVALID',
    });
  }
  return /^git@github\.com:/i.test(String(worldsRepoUrl).trim())
    ? `git@github.com:${parsed.owner}/${parsed.repo}.git`
    : `https://github.com/${parsed.owner}/${parsed.repo}`;
}

export function getEidoversePaths(worldsRepoUrl = DEFAULT_EIDOVERSE_WORLDS_REPO) {
  const normalizedRepoUrl = normalizeEidoverseWorldsRepo(worldsRepoUrl);
  const { owner, repo } = parseGitHubUrl(normalizedRepoUrl);
  const worlds = join(PATHS.repos, owner, repo);
  return Object.freeze({
    worlds,
    video: join(PATHS.repos, 'anima-research', 'eidoverse-video'),
    worldData: join(PATHS.data, 'eidoverse', 'worlds'),
    envFile: join(worlds, '.env.portos'),
  });
}

import { describe, expect, it } from 'vitest';
import { hostControlGetRouteFor, isHostControlRoute, READ_ACCESS_BY_MOUNT, readAccessMountFor } from './hostControlRoutes.js';

describe('isHostControlRoute (#16018)', () => {
  it('requires operator access for explicit prunable checkout archive', () => {
    expect(isHostControlRoute('POST', '/api/cos/schedule/branch-reconcile/checkouts/archive-prunable')).toBe(true);
  });

  it('requires operator access to preview or publish a Music Video Film copy', () => {
    const path = '/api/music-video/example/film-copy';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/music-video/:id/film-copy');
    expect(isHostControlRoute('HEAD', path)).toBe(true);
    expect(isHostControlRoute('POST', path)).toBe(true);
  });

  it.each([
    '/api/daw/sessions/example/bundle', '/api/daw/sessions/example/bundle-stream',
    '/api/writers-room/works/example/film-bundle', '/api/writers-room/works/example/film-bundle-stream',
    '/api/code-animation/films/example/bundle-stream', '/api/code-animation/films/example/video-history', '/api/music-video/mv-example/bundle-stream',
    '/api/world-builder/projects/world-1/scene/asset-pack',
  ])('gates the private bundle download %s', path => {
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
  });

  it('gates the World Builder asset pack export while keeping other World Builder reads open', () => {
    const path = '/api/world-builder/projects/world-1/scene/asset-pack';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/world-builder/projects/:id/scene/asset-pack');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/world-builder/projects')).toBe(false);
    expect(isHostControlRoute('GET', '/api/world-builder/projects/world-1/scene')).toBe(false);
  });

  it('gates all /api/daw reads including Suno sources by operator mount', () => {
    for (const path of [
      '/api/daw/projects',
      '/api/daw/sessions',
      '/api/daw/sessions/example',
      '/api/daw/sessions/example/suno/sources',
      '/api/daw/bounces/example/events',
      '/api/daw/future-read',
    ]) {
      expect(readAccessMountFor(path), path).toBe('/api/daw');
      expect(READ_ACCESS_BY_MOUNT['/api/daw']).toBe('operator');
      expect(hostControlGetRouteFor('GET', path), path).toBeNull();
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
    }
    expect(isHostControlRoute('OPTIONS', '/api/daw/sessions/example/suno/sources')).toBe(false);
  });
  it.each(['config', 'health', 'logs', 'update-preflight'])('classifies managed browser %s reads as host control', (endpoint) => {
    const path = `/api/browser/${endpoint}`;
    expect(hostControlGetRouteFor('GET', path)).toBe(`GET ${path}`);
    expect(isHostControlRoute('HEAD', path)).toBe(true);
  });

  it('gates MPFB2 status behind host control while keeping other humanoid avatar reads open', () => {
    const path = '/api/humanoid-avatars/mpfb2/status';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/humanoid-avatars/mpfb2/status');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/humanoid-avatars/presets')).toBe(false);
    expect(isHostControlRoute('GET', '/api/humanoid-avatars')).toBe(false);
    expect(isHostControlRoute('GET', '/api/humanoid-avatars/avatar-example')).toBe(false);
  });

  it('gates the MTPLX catalog search, which spawns the host mtplx CLI per request (#24476)', () => {
    const path = '/api/local-llm/mtplx/models/search';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/local-llm/mtplx/models/search');
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    // Sibling local-llm reads stay open; the pull/POST side is gated by method.
    expect(isHostControlRoute('GET', '/api/local-llm/mtplx/models')).toBe(false);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
  });

  it('gates outbound Hub search and LoRA suggestion reads while keeping local catalog reads open', () => {
    for (const path of [
      '/api/local-llm/huggingface-search',
      '/api/loras/suggestions',
      '/api/loras/search',
      '/api/loras/search/video',
    ]) {
      expect(hostControlGetRouteFor('GET', path), path).toBe(`GET ${path}`);
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
      expect(isHostControlRoute('OPTIONS', path), path).toBe(false);
    }
    // Plain catalog reads stay open for LocalLlmPlayground; `?variants=1` is gated in-handler.
    expect(hostControlGetRouteFor('GET', '/api/local-llm/catalog')).toBeNull();
    expect(isHostControlRoute('GET', '/api/local-llm/catalog')).toBe(false);
    expect(isHostControlRoute('GET', '/api/loras')).toBe(false);
  });

  it('gates credential-pool reads for slugs and UUIDs while keeping the services list open', () => {
    const route = 'GET /api/providers/services/:slug/credential-pool';
    for (const slug of ['openai', '33333333-3333-4333-8333-333333333333']) {
      const path = `/api/providers/services/${slug}/credential-pool`;
      expect(hostControlGetRouteFor('GET', path)).toBe(route);
      expect(isHostControlRoute('GET', path)).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    }
    expect(isHostControlRoute('GET', '/api/providers/services')).toBe(false);
    expect(isHostControlRoute('OPTIONS', '/api/providers/services/openai/credential-pool')).toBe(false);
  });

  it('matches nested repository document paths on GET and HEAD (#19495)', () => {
    const route = 'GET /api/apps/:id/documents/*docPath';
    const path = '/API/Apps/example-app/Documents/docs/guide.md';
    expect(hostControlGetRouteFor('GET', path)).toBe(route);
    expect(hostControlGetRouteFor('HEAD', path + '//')).toBe(route);
    expect(hostControlGetRouteFor('GET', '/api/apps/example-app/documents-preview')).toBeNull();
  });

  it.each([
    ['/api/brain/import/chatgpt/archive/example.json', '/api/brain/import'],
    ['/api/meatspace', '/api/meatspace'],
    ['/api/meatspace/genome/epigenetic/compliance', '/api/meatspace/genome'],
    ['/api/meatspace/export/mortalloom', '/api/meatspace'],
    ['/api/health/metrics/heartRate/daily', '/api/health'],
    ['/api/digital-twin/autobiography/prompt/example-id', '/api/digital-twin/autobiography'],
    ['/api/digital-twin/documents/example-id', '/api/digital-twin'],
    ['/api/digital-twin/identity/cross-insights', '/api/digital-twin/identity'],
    ['/api/insights/genome-health', '/api/insights'],
  ])('classifies private reads at %s as host control by their operator mount (#23135)', (path, mount) => {
    expect(readAccessMountFor(path)).toBe(mount);
    expect(READ_ACCESS_BY_MOUNT[mount]).toBe('operator');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
  });

  it('gates /api/instances reads to the operator while peer endpoints stay reachable (#24000)', () => {
    for (const path of ['/api/instances', '/api/instances/tailnet-suffix', '/api/instances/peers/tailcat/forwards',
      '/api/instances/peers/tailcat/serve', '/api/instances/peers/tailcat/devices', '/api/instances/peers/p1/full-sync-coverage']) {
      expect(isHostControlRoute('GET', path)).toBe(true);
    }
    expect(isHostControlRoute('GET', '/api/instances/sync-status')).toBe(false);
    expect(isHostControlRoute('POST', '/api/instances/peers/announce')).toBe(false);
    expect(isHostControlRoute('POST', '/api/instances/peers/sync-categories')).toBe(false);
  });

  it('gates the private Human Actions, Sharing, User Actions and Privacy reads by mount', () => {
    for (const path of [
      '/api/human-actions', '/api/sharing/buckets', '/api/user-actions', '/api/privacy/brokers',
      '/api/privacy/optout/schedule',
    ]) {
      expect(READ_ACCESS_BY_MOUNT[readAccessMountFor(path)], path).toBe('operator');
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
    }
  });

  it('gates the Feature Agents reads and the private per-app agent reads (#24003)', () => {
    for (const path of [
      '/api/feature-agents', '/api/feature-agents/example-agent', '/api/feature-agents/example-agent/runs',
      '/api/feature-agents/example-agent/output', '/api/apps/example-app/work-tracker',
      '/api/apps/example-app/claim-reviewers',
    ]) {
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
    }
  });

  it('gates the Telegram and self-update reads by mount (#24004)', () => {
    for (const path of ['/api/telegram/status', '/api/update/status', '/api/update/software/history']) {
      expect(READ_ACCESS_BY_MOUNT[readAccessMountFor(path)], path).toBe('operator');
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
    }
  });

  it('gates a new read under an operator mount with no further edit (#23660)', () => {
    for (const path of ['/api/github/example-new-read', '/api/jira/example/new/read', '/API/Notes/Example-New-Read//']) {
      expect(hostControlGetRouteFor('GET', path), path).toBeNull();
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', path), path).toBe(true);
    }
    // OPTIONS stays open everywhere, and a mount's neighbour is not under it.
    expect(isHostControlRoute('OPTIONS', '/api/github/example-new-read')).toBe(false);
    expect(readAccessMountFor('/api/github-example')).toBeNull();
    expect(isHostControlRoute('GET', '/api/github-example')).toBe(false);
  });

  it('resolves a path to its longest mount, so a nested mount declares its own reads (#23660)', () => {
    expect(readAccessMountFor('/api/media/devices')).toBe('/api/media');
    expect(isHostControlRoute('GET', '/api/media/devices')).toBe(true);
    expect(readAccessMountFor('/api/media/annotations/example')).toBe('/api/media/annotations');
    expect(isHostControlRoute('GET', '/api/media/annotations/example')).toBe(false);
    expect(readAccessMountFor('/api/apps/example-app/reference-repos')).toBe('/api/apps/:appId/reference-repos');
    expect(hostControlGetRouteFor('GET', '/api/apps/example-app/reference-repos')).toBeNull();
    expect(isHostControlRoute('HEAD', '/API/Apps/Example-App/Reference-Repos/')).toBe(true);
    expect(isHostControlRoute('GET', '/api/cos/example-new-read')).toBe(false);
  });

  it('keeps OAuth redirects and always-public reads open under operator mounts (#23660)', () => {
    for (const path of ['/api/calendar/google/oauth/callback', '/api/spotify/oauth/callback/', '/api/eidoverse/travel/guest']) {
      expect(READ_ACCESS_BY_MOUNT[readAccessMountFor(path)], path).toBe('operator');
      expect(isHostControlRoute('GET', path), path).toBe(false);
    }
    expect(isHostControlRoute('GET', '/api/calendar/google/oauth/callback/extra')).toBe(true);
    expect(isHostControlRoute('GET', '/api/spotify/status')).toBe(true);
  });

  it('gates every /api write by default, whatever its family or spelling', () => {
    for (const [method, path] of [
      ['POST', '/api/apps/example-app/start'],
      ['DELETE', '/api/apps/example-app'],
      ['DELETE', '/api/auth/password'],
      ['DELETE', '/api/auth/sessions'],
      ['PUT', '/api/settings'],
      ['PATCH', '/api/brain/memories/example-id'],
      ['post', '/API/Example-New-Route/'],
      ['PROPFIND', '/api/example'],
      ['POST', '/api//runs'],
      ['POST', '/api'],
    ]) expect(isHostControlRoute(method, path), `${method} ${path}`).toBe(true);
  });

  it('leaves writes outside /api to their own routers', () => {
    expect(isHostControlRoute('POST', '/outside-api/example')).toBe(false);
    expect(isHostControlRoute('POST', '/apix/example')).toBe(false);
  });

  it('opens only the public, peer, bootstrap, broker and exposed-API surfaces, in any case', () => {
    for (const [method, path] of [
      ['POST', '/api/auth/login'],
      ['POST', '/API/Auth/Logout/'],
      ['POST', '/api/peer-sync/push'],
      ['POST', '/api/Peer-Sync/Push/'],
      ['POST', '/api/instances/peers/announce'],
      ['POST', '/api/instances/peers/pair-secret'],
      ['POST', '/api/federation/media/v1/jobs'],
      ['POST', '/api/managed-visitors/v1/admissions'],
      ['POST', '/api/voice/public/synthesize'],
    ]) expect(isHostControlRoute(method, path), `${method} ${path}`).toBe(false);
  });

  it('keeps a peer surface to its listed methods and refuses ambiguous spellings', () => {
    // The surface admits only GET here, and only POST on the push.
    expect(isHostControlRoute('DELETE', '/api/peer-sync/manifest')).toBe(true);
    expect(isHostControlRoute('PUT', '/api/peer-sync/push')).toBe(true);
    // A prefix match cannot be argued past by a path a later layer normalizes.
    expect(isHostControlRoute('POST', '/api/federation/media/v1/../../apps/example/start')).toBe(true);
    expect(isHostControlRoute('POST', '/api/federation/media/v1/%2e%2e/apps')).toBe(true);
    // Neighbours of an exact public path are not public.
    expect(isHostControlRoute('POST', '/api/auth/login-example')).toBe(true);
    expect(isHostControlRoute('POST', '/api/managed-visitors/v10/admissions')).toBe(true);
    expect(isHostControlRoute('POST', '/api/voice/publicity')).toBe(true);
  });

  it('opens reads under open mounts except the listed sensitive GETs, which HEAD follows', () => {
    expect(isHostControlRoute('GET', '/api/apps')).toBe(false);
    expect(isHostControlRoute('GET', '/api/apps/example')).toBe(true);
    expect(isHostControlRoute('HEAD', '/api/apps/QUALITY-FEDERATION/')).toBe(false);
    expect(isHostControlRoute('OPTIONS', '/api/apps')).toBe(false);
    expect(isHostControlRoute('GET', '/api/scaffold/templates')).toBe(false);
    expect(isHostControlRoute('GET', '/api/scaffold/directories')).toBe(true);
    expect(isHostControlRoute('HEAD', '/API/Scaffold/Directories//')).toBe(true);
    expect(hostControlGetRouteFor('GET', '/api/browser/downloads/example.zip')).toBe('GET /api/browser/downloads/:name');
    expect(isHostControlRoute('GET', '/api/messages/accounts/example-account/bridge/slack/channels')).toBe(true);
    expect(hostControlGetRouteFor('GET', '/api/browser/downloads/example.zip/extra')).toBeNull();
    expect(hostControlGetRouteFor('POST', '/api/scaffold/directories')).toBeNull();
    expect(hostControlGetRouteFor('GET', '/api/browser/logs')).toBe('GET /api/browser/logs');
    expect(hostControlGetRouteFor('GET', '/api/apps/app-001/logs')).toBe('GET /api/apps/:id/logs');
    expect(isHostControlRoute('GET', '/api/agents')).toBe(true);
    for (const path of [
      '/api/cos/mind', '/api/cos/mind/stream', '/api/cos/mind/context', '/api/cos/mind/journal',
      '/api/cos/mind/signals', '/api/cos/mind/tools', '/api/cos/mind/runtime', '/api/cos/mind/visibility',
      '/api/cos/mind/maintainer', '/api/cos/mind/maintainer/watchdog', '/api/cos/mind/reflection',
      '/api/cos/agents/agent-001', '/api/cos/agents/agent-001/prompt',
      '/api/cos/schedule/branch-reconcile', '/api/cos/automation-optimizer/inventory',
    ]) expect(isHostControlRoute('GET', path), path).toBe(true);
    for (const path of [
      '/api/logs/portos-server',
      '/api/browser/logs',
      '/api/apps/app-001/logs',
      '/api/apps/app-001/repository-sources',
      '/api/apps/app-001/upstream-contributions',
      '/api/apps/app-001/upstream-screen',
      '/api/apps/app-001/removal-preview',
      '/api/apps/app-001/quality-schedule',
      '/api/update/software/homebrew',
      '/api/git/submodules/status',
      '/api/media/devices',
      '/api/rigging/readiness',
      '/api/image-gen/setup/moss-install',
      '/api/image-to-3d/targets/trellis2/install',
      '/api/voice/facetime/status',
      '/api/voice/facetime/software',
      '/api/voice/avatar/status',
      '/api/local-llm/install/status',
      '/api/voice/realtime/status',
      '/api/voice/qwen3/status',
      '/api/voice/studio/status',
      '/api/local-llm/conversational-gemma/status',
      '/api/settings/media-share-candidates',
      '/api/update/software',
      '/api/update/node-runtime',
      '/api/docker-containment/status',
      '/api/eidoverse/travel/destinations',
      '/api/eidoverse/world/status',
      '/api/remote-desktop/status',
      '/api/privacy/broker-cases/example-case/evidence',
      '/api/privacy/optout/digest',
      '/api/data/cos/storage/recording/2020-01-02/example-agent',
    ]) {
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}//`), path).toBe(true);
    }
  });

  it.each([
    ['/api/timeline/day', '/api/timeline'],
    ['/api/timeline/search', '/api/timeline'],
    ['/api/runs', '/api/runs'],
    ['/api/runs/example-run/prompt', '/api/runs'],
    ['/api/review/items', '/api/review'],
    ['/api/review/required-ci-migrations/example-id', '/api/review'],
    ['/api/ask', '/api/ask'],
    ['/api/ask/example-conv', '/api/ask'],
    ['/api/brain/people', '/api/brain'],
    ['/api/brain/reconcile/parity', '/api/brain'],
    ['/api/memory', '/api/memory'],
    ['/api/memory/example-id/runs', '/api/memory'],
    ['/api/meatspace/post/sessions/example-id', '/api/meatspace'],
    ['/api/mortalloom/status', '/api/mortalloom'],
  ])('gates private operator read %s by its operator mount (#23349)', (path, mount) => {
    expect(readAccessMountFor(path)).toBe(mount);
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}//`)).toBe(true);
  });

  it('preserves PEER_API_SURFACE precedence over operator mounts (#23349)', () => {
    for (const path of [
      '/api/memory/sync',
      '/api/brain/sync',
      '/api/brain/reconcile/checksum',
      '/api/brain/reconcile/snapshot',
      '/api/brain/reconcile/manifest',
      '/api/apps/quality-federation',
    ]) {
      expect(hostControlGetRouteFor('GET', path), path).toBeNull();
      expect(isHostControlRoute('GET', path), path).toBe(false);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(false);
    }
    // Ambiguous spellings and sibling paths must not borrow peer-surface precedence.
    expect(isHostControlRoute('GET', '/api/memory/sync//')).toBe(true);
    expect(isHostControlRoute('GET', '/api/memory/sync/../graph')).toBe(true);
    expect(isHostControlRoute('GET', '/api/memory/sync/extra')).toBe(true);
    expect(isHostControlRoute('GET', '/api/brain/sync/extra')).toBe(true);
  });

  it('gates Music Video shot-code render logs on GET and HEAD while keeping shot-code metadata open', () => {
    const path = '/api/music-video/mv-example/shot-code/jobs/scr-1/log';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/music-video/:id/shot-code/jobs/:jobId/log');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/music-video/mv-example/shot-code')).toBe(false);
  });

  it('gates Music Video composition document export on GET and HEAD while keeping document manifest reads open', () => {
    const path = '/api/music-video/mv-example/composition/document/export';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/music-video/:id/composition/document/export');
    expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`)).toBe('GET /api/music-video/:id/composition/document/export');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('GET', '/API/Music-Video/mv-example/Composition/Document/Export/')).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/music-video/mv-example/composition/document')).toBe(false);
  });

  it('gates Music Video publish-kit ffprobe reads on GET and HEAD while keeping project reads open', () => {
    for (const [path, route] of [
      ['/api/music-video/mv-example/publish-kit/crop-preview', 'GET /api/music-video/:id/publish-kit/crop-preview'],
      ['/api/music-video/mv-example/publish-kit/frame-source', 'GET /api/music-video/:id/publish-kit/frame-source'],
    ]) {
      expect(hostControlGetRouteFor('GET', path), path).toBe(route);
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
      expect(isHostControlRoute('OPTIONS', path), path).toBe(false);
    }
    expect(isHostControlRoute('GET', '/api/music-video/mv-example')).toBe(false);
  });

  it('gates Music Video shot final-preview on GET and HEAD while keeping project reads open', () => {
    const path = '/api/music-video/mv-example/scenes/scene-1/final-preview';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/music-video/:id/scenes/:sceneId/final-preview');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/music-video/mv-example')).toBe(false);
  });

  it('gates Music Video shot image-treatment preview on GET and HEAD while keeping project reads open', () => {
    const path = '/api/music-video/mv-example/scenes/scene-1/image-treatment';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/music-video/:id/scenes/:sceneId/image-treatment');
    expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`)).toBe('GET /api/music-video/:id/scenes/:sceneId/image-treatment');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/music-video/mv-example')).toBe(false);
  });

  it('gates Film start-check on GET and HEAD while keeping Writers Room work reads open', () => {
    const path = '/api/writers-room/works/example/film/start-check';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/writers-room/works/:id/film/start-check');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/writers-room/works/example')).toBe(false);
  });

  it('gates Film shot image-treatment preview on GET and HEAD while keeping Writers Room work reads open', () => {
    const path = '/api/writers-room/works/example/film/shots/A1/image-treatment';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/writers-room/works/:id/film/shots/:shotId/image-treatment');
    expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`)).toBe('GET /api/writers-room/works/:id/film/shots/:shotId/image-treatment');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/writers-room/works/example')).toBe(false);
  });

  it('gates uncached PDF export GET routes on GET and HEAD while keeping sibling reads open', () => {
    for (const [path, route] of [
      ['/api/decks/00000000-0000-4000-8000-000000000001/print.pdf', 'GET /api/decks/:id/print.pdf'],
      ['/api/tabletop/00000000-0000-4000-8000-000000000001/print.pdf', 'GET /api/tabletop/:id/print.pdf'],
      ['/api/pipeline/series/00000000-0000-4000-8000-000000000001/seasons/00000000-0000-4000-8000-000000000002/volume.pdf', 'GET /api/pipeline/series/:id/seasons/:seasonId/volume.pdf'],
      ['/api/pipeline/issues/00000000-0000-4000-8000-000000000001/comic.pdf', 'GET /api/pipeline/issues/:id/comic.pdf'],
      ['/api/pipeline/series/00000000-0000-4000-8000-000000000001/export/interior.pdf', 'GET /api/pipeline/series/:id/export/interior.pdf'],
    ]) {
      expect(hostControlGetRouteFor('GET', path), path).toBe(route);
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
      expect(isHostControlRoute('OPTIONS', path), path).toBe(false);
    }
    expect(isHostControlRoute('GET', '/api/decks')).toBe(false);
    expect(isHostControlRoute('GET', '/api/decks/00000000-0000-4000-8000-000000000001')).toBe(false);
    expect(isHostControlRoute('GET', '/api/tabletop')).toBe(false);
    expect(isHostControlRoute('GET', '/api/tabletop/00000000-0000-4000-8000-000000000001')).toBe(false);
    expect(isHostControlRoute('GET', '/api/pipeline/series')).toBe(false);
    expect(isHostControlRoute('GET', '/api/pipeline/series/00000000-0000-4000-8000-000000000001')).toBe(false);
  });

  it('gates Video Timeline waveform on GET and HEAD while keeping other timeline reads open', () => {
    const path = '/api/video-timeline/waveform';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/video-timeline/waveform');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/video-timeline/projects')).toBe(false);
    expect(isHostControlRoute('GET', '/api/video-timeline/projects/example')).toBe(false);
    expect(isHostControlRoute('GET', '/api/video-timeline/projects/example/storage/earlier')).toBe(true);
    expect(isHostControlRoute('GET', '/api/video-timeline/releases')).toBe(false);
  });

  it('gates local track beat analysis on GET and HEAD while leaving library inventory readable', () => {
    const path = '/api/tracks/library/beats';
    expect(hostControlGetRouteFor('GET', path)).toBe(`GET ${path}`);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
    expect(isHostControlRoute('GET', '/api/tracks')).toBe(false);
    expect(isHostControlRoute('GET', '/api/tracks/library')).toBe(false);
  });

  it('gates app forge issue/PR and repair-resolution GET routes on GET and HEAD while keeping /api/apps open', () => {
    for (const [path, route] of [
      ['/api/apps/example-app/fork-issues', 'GET /api/apps/:id/fork-issues'],
      ['/api/apps/example-app/upstream-issues', 'GET /api/apps/:id/upstream-issues'],
      ['/api/apps/example-app/upstream-pull-requests', 'GET /api/apps/:id/upstream-pull-requests'],
      ['/api/apps/example-app/pull-requests/1/repair-resolution', 'GET /api/apps/:id/pull-requests/:number/repair-resolution'],
    ]) {
      expect(hostControlGetRouteFor('GET', path), path).toBe(route);
      expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`), path).toBe(route);
      expect(isHostControlRoute('GET', path), path).toBe(true);
      expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`), path).toBe(true);
      expect(isHostControlRoute('OPTIONS', path), path).toBe(false);
    }
    expect(isHostControlRoute('GET', '/api/apps')).toBe(false);
  });

  it('gates CoS permission requests on GET and HEAD while leaving OPTIONS open', () => {
    const path = '/api/cos/permission-requests';
    expect(hostControlGetRouteFor('GET', path)).toBe('GET /api/cos/permission-requests');
    expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`)).toBe('GET /api/cos/permission-requests');
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}/`)).toBe(true);
    expect(isHostControlRoute('OPTIONS', path)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { hostControlGetRouteFor, isHostControlRoute } from './hostControlRoutes.js';

describe('isHostControlRoute (#16018)', () => {
  it.each(['config', 'logs', 'update-preflight'])('classifies managed browser %s reads as host control', (endpoint) => {
    const path = `/api/browser/${endpoint}`;
    expect(hostControlGetRouteFor('GET', path)).toBe(`GET ${path}`);
    expect(isHostControlRoute('HEAD', path)).toBe(true);
  });

  it('matches nested repository document paths on GET and HEAD (#19495)', () => {
    const route = 'GET /api/apps/:id/documents/*docPath';
    const path = '/API/Apps/example-app/Documents/docs/guide.md';
    expect(hostControlGetRouteFor('GET', path)).toBe(route);
    expect(hostControlGetRouteFor('HEAD', path + '//')).toBe(route);
    expect(hostControlGetRouteFor('GET', '/api/apps/example-app/documents-preview')).toBeNull();
  });

  it.each([
    ['/api/brain/import/chatgpt/archive/example.json', '/api/brain/*path'],
    ['/api/meatspace', '/api/meatspace'],
    ['/api/meatspace/genome/epigenetic/compliance', '/api/meatspace/*path'],
    ['/api/meatspace/export/mortalloom', '/api/meatspace/*path'],
    ['/api/health/metrics/heartRate/daily', '/api/health/metrics/:metricName/daily'],
    ['/api/digital-twin/autobiography/prompt/example-id', '/api/digital-twin/autobiography/prompt/:id'],
    ['/api/digital-twin/documents/example-id', '/api/digital-twin/documents/:id'],
    ['/api/digital-twin/identity/cross-insights', '/api/digital-twin/identity/cross-insights'],
    ['/api/insights/genome-health', '/api/insights/genome-health'],
  ])('classifies private reads at %s as host control (#23135)', (path, pattern) => {
    expect(hostControlGetRouteFor('GET', path)).toBe(`GET ${pattern}`);
    expect(hostControlGetRouteFor('HEAD', path.toUpperCase() + '/')).toBe(`GET ${pattern}`);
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

  it('opens reads except the listed sensitive GETs, which HEAD follows', () => {
    expect(isHostControlRoute('GET', '/api/apps')).toBe(false);
    expect(isHostControlRoute('GET', '/api/apps/example')).toBe(true);
    expect(isHostControlRoute('HEAD', '/api/apps/QUALITY-FEDERATION/')).toBe(false);
    expect(isHostControlRoute('OPTIONS', '/api/apps')).toBe(false);
    expect(isHostControlRoute('GET', '/api/scaffold/templates')).toBe(false);
    expect(isHostControlRoute('GET', '/api/scaffold/directories')).toBe(true);
    expect(isHostControlRoute('HEAD', '/API/Scaffold/Directories//')).toBe(true);
    expect(hostControlGetRouteFor('GET', '/api/browser/downloads/example.zip')).toBe('GET /api/browser/downloads/:name');
    expect(hostControlGetRouteFor('GET', '/api/messages/accounts/example-account/bridge/slack/channels'))
      .toBe('GET /api/messages/accounts/:id/bridge/slack/channels');
    expect(hostControlGetRouteFor('GET', '/api/browser/downloads/example.zip/extra')).toBeNull();
    expect(hostControlGetRouteFor('POST', '/api/scaffold/directories')).toBeNull();
    expect(hostControlGetRouteFor('GET', '/api/logs/portos-server')).toBe('GET /api/logs/:processName');
    expect(hostControlGetRouteFor('GET', '/api/browser/logs')).toBe('GET /api/browser/logs');
    expect(hostControlGetRouteFor('GET', '/api/apps/app-001/logs')).toBe('GET /api/apps/:id/logs');
    expect(hostControlGetRouteFor('GET', '/api/update/software/homebrew')).toBe('GET /api/update/software/homebrew');
    expect(hostControlGetRouteFor('GET', '/api/agents')).toBe('GET /api/agents');
    for (const path of [
      '/api/cos/mind', '/api/cos/mind/stream', '/api/cos/mind/context', '/api/cos/mind/journal',
      '/api/cos/mind/signals', '/api/cos/mind/tools', '/api/cos/mind/runtime', '/api/cos/mind/visibility',
      '/api/cos/mind/maintainer', '/api/cos/mind/maintainer/watchdog', '/api/cos/mind/reflection',
      '/api/cos/agents/agent-001', '/api/cos/agents/agent-001/prompt',
    ]) expect(isHostControlRoute('GET', path), path).toBe(true);
    for (const path of [
      '/api/logs/portos-server',
      '/api/browser/logs',
      '/api/apps/app-001/logs',
      '/api/apps/app-001/repository-sources',
      '/api/apps/app-001/removal-preview',
      '/api/apps/app-001/quality-schedule',
      '/api/update/software/homebrew',
      '/api/git/submodules/status',
      '/api/media/devices',
      '/api/rigging/readiness',
      '/api/image-gen/setup/moss-install',
      '/api/voice/facetime/status',
      '/api/voice/avatar/status',
      '/api/local-llm/install/status',
      '/api/voice/realtime/status',
      '/api/voice/qwen3/status',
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
    ['/api/timeline/day', '/api/timeline/*path'],
    ['/api/timeline/search', '/api/timeline/*path'],
    ['/api/timeline/sources', '/api/timeline/*path'],
    ['/api/runs', '/api/runs'],
    ['/api/runs/example-run', '/api/runs/*path'],
    ['/api/runs/example-run/prompt', '/api/runs/*path'],
    ['/api/runs/example-run/output', '/api/runs/*path'],
    ['/api/review/items', '/api/review/*path'],
    ['/api/review/counts', '/api/review/*path'],
    ['/api/review/queue', '/api/review/*path'],
    ['/api/review/required-ci-migrations/example-id', '/api/review/*path'],
    ['/api/ask', '/api/ask'],
    ['/api/ask/example-conv', '/api/ask/*path'],
    ['/api/brain/people', '/api/brain/*path'],
    ['/api/brain/projects/example-id', '/api/brain/*path'],
    ['/api/brain/memories', '/api/brain/*path'],
    ['/api/brain/reconcile/parity', '/api/brain/*path'],
    ['/api/memory', '/api/memory'],
    ['/api/memory/graph', '/api/memory/*path'],
    ['/api/memory/example-id/runs', '/api/memory/*path'],
    ['/api/meatspace/alcohol', '/api/meatspace/*path'],
    ['/api/meatspace/alcohol/daily', '/api/meatspace/*path'],
    ['/api/meatspace/nicotine/daily', '/api/meatspace/*path'],
    ['/api/meatspace/post/sessions/example-id', '/api/meatspace/*path'],
  ])('gates private operator read %s via wildcard pattern (#23349)', (path, pattern) => {
    expect(hostControlGetRouteFor('GET', path)).toBe(`GET ${pattern}`);
    expect(hostControlGetRouteFor('HEAD', `${path.toUpperCase()}/`)).toBe(`GET ${pattern}`);
    expect(isHostControlRoute('GET', path)).toBe(true);
    expect(isHostControlRoute('HEAD', `${path.toUpperCase()}//`)).toBe(true);
  });

  it('preserves PEER_API_SURFACE precedence over wildcard GET gates (#23349)', () => {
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
});

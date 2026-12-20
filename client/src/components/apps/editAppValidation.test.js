import { describe, it, expect } from 'vitest';
import {
  buildInitialAppForm,
  validateEditAppForm,
  DEPLOYMENT_MODEL_LIMIT,
  PORT_FIELDS,
} from './editAppValidation';
import { toPriorityRows } from './AppAuditPrioritiesEditor';
import { LAYERED_RULES_LIMIT } from './LayeredIntelligenceTab';

const BASE_APP = {
  id: 'app-1',
  name: 'My App',
  repoPath: '/repo/my-app',
  workTracker: 'auto',
};

function makeForm(overrides = {}, app = BASE_APP) {
  const initialForm = buildInitialAppForm(app);
  return { initialForm, formData: { ...initialForm, ...overrides } };
}

describe('buildInitialAppForm', () => {
  it('fills safe defaults for optional app fields', () => {
    const form = buildInitialAppForm(BASE_APP);
    expect(form.name).toBe('My App');
    expect(form.icon).toBe('package');
    expect(form.repoPath).toBe('/repo/my-app');
    expect(form.uiPort).toBe('');
    expect(form.devUiPort).toBe('');
    expect(form.apiPort).toBe('');
    expect(form.tlsPort).toBe('');
    expect(form.editorCommand).toBe('code .');
    expect(form.workTracker).toBe('auto');
    expect(form.forgeAccount).toBe('');
    expect(form.useAutoMerge).toBe(false);
    expect(form.autoApprovePR).toBe(false);
    expect(form.adminMerge).toBe(false);
    expect(form.verifyRepoStateOnCompletion).toBe(true);
    expect(form.publishQualitySnapshot).toBe(false);
    expect(form.skillDiscovery).toBe(false);
    expect(form.deploymentModel).toBe('');
    expect(form.datadogEnabled).toBe(false);
  });

  it('guards non-string forgeAccount and deploymentModel values', () => {
    const form = buildInitialAppForm({
      ...BASE_APP,
      forgeAccount: 42,
      deploymentModel: { invalid: true },
    });
    expect(form.forgeAccount).toBe('');
    expect(form.deploymentModel).toBe('');
  });

  it('joins list fields and derives lifecycle status port', () => {
    const form = buildInitialAppForm({
      ...BASE_APP,
      apiPort: 9000,
      startCommands: ['npm start', 'npm run worker'],
      pm2ProcessNames: ['web', 'worker'],
      prReviewerAuthorPolicy: { logins: ['alice', 'bob'] },
      trustedIssueAuthorPolicy: { logins: ['carol'] },
    });
    expect(form.startCommands).toBe('npm start\nnpm run worker');
    expect(form.pm2ProcessNames).toBe('web, worker');
    expect(form.lifecyclePort).toBe('9000');
    expect(form.prReviewerAuthors).toBe('alice, bob');
    expect(form.trustedIssueAuthors).toBe('carol');
  });

  it('defaults useAutoMerge on for PortOS itself', () => {
    expect(buildInitialAppForm({ ...BASE_APP, id: 'portos-default' }).useAutoMerge).toBe(true);
  });
});

describe('mergeHandoffMinQueuedRuns form field', () => {
  it('shows the saved threshold and blank when handoff is disabled', () => {
    expect(buildInitialAppForm({ ...BASE_APP, mergeHandoffMinQueuedRuns: 5 }).mergeHandoffMinQueuedRuns).toBe('5');
    expect(buildInitialAppForm(BASE_APP).mergeHandoffMinQueuedRuns).toBe('');
    expect(buildInitialAppForm({ ...BASE_APP, mergeHandoffMinQueuedRuns: 0 }).mergeHandoffMinQueuedRuns).toBe('');
    expect(buildInitialAppForm({ ...BASE_APP, mergeHandoffMinQueuedRuns: '5' }).mergeHandoffMinQueuedRuns).toBe('');
  });

  it('accepts blank and whole numbers from 1 to 10000', () => {
    for (const value of ['', '   ', '1', ' 250 ', '10000']) {
      expect(validateEditAppForm({ ...makeForm({ mergeHandoffMinQueuedRuns: value }), liConfig: null })).toBeNull();
    }
  });

  it.each(['0', '-3', '1.5', '10001', 'abc', '1e3'])('routes invalid threshold %s to workflow', (value) => {
    expect(validateEditAppForm({ ...makeForm({ mergeHandoffMinQueuedRuns: value }), liConfig: null })).toEqual({
      tab: 'workflow',
      error: 'Pending-merge CI backlog threshold must be a whole number between 1 and 10,000, or blank to disable.',
    });
  });
});

describe('validateEditAppForm', () => {
  it('returns null for a valid form', () => {
    const { initialForm, formData } = makeForm({ uiPort: '3000', apiPort: '3001' });
    expect(validateEditAppForm({ initialForm, formData, liConfig: { rules: '' } })).toBeNull();
  });

  it('routes missing name or repoPath to general', () => {
    expect(validateEditAppForm({ ...makeForm({ name: '   ' }), liConfig: null })).toEqual({
      tab: 'general',
      error: 'Name and Repository Path are required.',
    });
    expect(validateEditAppForm({ ...makeForm({ repoPath: '' }), liConfig: null })).toEqual({
      tab: 'general',
      error: 'Name and Repository Path are required.',
    });
  });

  it.each(PORT_FIELDS)('routes invalid %s (%s) to ports', (key, label) => {
    for (const bad of ['1.5', '1e3', '0', '65536', '-1']) {
      expect(validateEditAppForm({ ...makeForm({ [key]: bad }), liConfig: null })).toEqual({
        tab: 'ports',
        error: `${label} must be a whole number between 1 and 65535.`,
      });
    }
  });

  it('routes incomplete lifecycle config to commands', () => {
    const result = validateEditAppForm({
      ...makeForm({ lifecycleEnabled: true, lifecycleStart: 'npm start', lifecyclePort: '3000' }),
      liConfig: null,
    });
    expect(result).toEqual({
      tab: 'commands',
      error: 'Set start, stop, and restart commands and a status port from 1 to 65535.',
    });
  });

  it('routes out-of-range lifecycle status port to commands', () => {
    const result = validateEditAppForm({
      ...makeForm({
        lifecycleEnabled: true,
        lifecycleStart: 'npm start',
        lifecycleStop: 'npm stop',
        lifecycleRestart: 'npm restart',
        lifecyclePort: '70000',
      }),
      liConfig: null,
    });
    expect(result).toEqual({
      tab: 'commands',
      error: 'Set start, stop, and restart commands and a status port from 1 to 65535.',
    });
  });

  it('routes missing or invalid native launch fields to commands when lifecycle is off', () => {
    expect(validateEditAppForm({
      ...makeForm({
        nativeLaunchEnabled: true,
        nativeLaunchLabel: 'Desktop',
        nativeLaunchProcessName: 'my-app',
        nativeLaunchCommand: '',
      }),
      liConfig: null,
    })).toEqual({
      tab: 'commands',
      error: 'Native launch command is required.',
    });

    expect(validateEditAppForm({
      ...makeForm({
        nativeLaunchEnabled: true,
        nativeLaunchLabel: 'Desktop',
        nativeLaunchProcessName: 'bad process!',
        nativeLaunchCommand: './run',
      }),
      liConfig: null,
    })).toEqual({
      tab: 'commands',
      error: 'Native PM2 process name may contain only letters, numbers, dots, underscores, and hyphens.',
    });
  });

  it('routes changed invalid featurePriorities to workflow and ignores unchanged ones', () => {
    const badRow = [{ id: 'a', label: 'Quoted', paths: ["src/it's/**"], priority: 'P3' }];
    // Unchanged from initial app record: skipped.
    expect(validateEditAppForm({
      ...makeForm({}, { ...BASE_APP, featurePriorities: badRow }),
      liConfig: null,
    })).toBeNull();

    // Changed in the form: validated and routed to workflow.
    const result = validateEditAppForm({
      ...makeForm({ featurePriorities: toPriorityRows(badRow) }),
      liConfig: null,
    });
    expect(result?.tab).toBe('workflow');
    expect(result?.error).toContain('no quotes or backticks');
  });

  it('routes over-limit deploymentModel to workflow', () => {
    expect(validateEditAppForm({
      ...makeForm({ deploymentModel: 'x'.repeat(DEPLOYMENT_MODEL_LIMIT + 1) }),
      liConfig: null,
    })).toEqual({
      tab: 'workflow',
      error: `Deployment model for quality audits must be ${DEPLOYMENT_MODEL_LIMIT.toLocaleString('en-US')} characters or fewer.`,
    });
  });

  it('routes over-limit Layered Intelligence rules to intelligence', () => {
    expect(validateEditAppForm({
      ...makeForm(),
      liConfig: { rules: 'x'.repeat(LAYERED_RULES_LIMIT + 1) },
    })).toEqual({
      tab: 'intelligence',
      error: `Guidance rules must be ${LAYERED_RULES_LIMIT.toLocaleString('en-US')} characters or fewer.`,
    });
  });
});

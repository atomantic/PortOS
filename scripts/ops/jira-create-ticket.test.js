import { execFileSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  USAGE,
  getActiveSprintId,
  main,
  parseArgs,
  resolveEpic,
  selectActiveSprint
} from './jira-create-ticket.js';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'jira-create-ticket.js');

describe('jira-create-ticket', () => {
  describe('parseArgs', () => {
    it('applies defaults and parses all supported options', () => {
      expect(parseArgs(['--app', 'my-app', '--summary', 'Add widget'])).toEqual({
        app: 'my-app',
        summary: 'Add widget',
        sprint: true,
        sprintExplicit: false,
        points: 1
      });

      expect(parseArgs([
        '--app', 'my-app',
        '--summary', 'Fix crash',
        '--description', 'Stack trace attached',
        '--type', 'Bug',
        '--points', '0',
        '--no-sprint',
        '--sprint-pattern', '^Sprint \\d+',
        '--epic', 'PROJ-42',
        '--assignee', 'alice'
      ])).toEqual({
        app: 'my-app',
        summary: 'Fix crash',
        description: 'Stack trace attached',
        type: 'Bug',
        points: 0,
        sprint: false,
        sprintExplicit: false,
        sprintPattern: '^Sprint \\d+',
        epic: 'PROJ-42',
        assignee: 'alice'
      });

      expect(parseArgs(['--app', 'my-app', '--summary', 'Explicit sprint', '--sprint']).sprintExplicit).toBe(true);
    });

    it('returns help sentinel on --help and -h', () => {
      expect(parseArgs(['--help'])).toEqual({ help: true });
      expect(parseArgs(['-h'])).toEqual({ help: true });
    });

    it('throws on missing values, invalid points, or unknown options', () => {
      expect(() => parseArgs(['--app'])).toThrow('Missing value for --app');
      expect(() => parseArgs(['--points', 'abc'])).toThrow('Invalid --points value');
      expect(() => parseArgs(['--bogus'])).toThrow('Unknown option: --bogus');
    });
  });

  describe('selectActiveSprint', () => {
    const sprints = [
      { id: 10, name: 'Support Queue' },
      { id: 20, name: 'Sprint 42' }
    ];

    it('returns null when no active sprints exist', () => {
      expect(selectActiveSprint([])).toBeNull();
    });

    it('prefers "Sprint NN" by default and falls back to the first active sprint', () => {
      expect(selectActiveSprint(sprints)).toEqual({
        sprint: { id: 20, name: 'Sprint 42' },
        matchedPattern: true
      });
      expect(selectActiveSprint([{ id: 10, name: 'Support Queue' }])).toEqual({
        sprint: { id: 10, name: 'Support Queue' },
        matchedPattern: false
      });
    });

    it('prefers the sprint matching an explicit sprintPattern and reports fallback when unmatched', () => {
      expect(selectActiveSprint(sprints, '^Support')).toEqual({
        sprint: { id: 10, name: 'Support Queue' },
        matchedPattern: true
      });
      expect(selectActiveSprint(sprints, '^Iteration \\d+')).toEqual({
        sprint: { id: 10, name: 'Support Queue' },
        matchedPattern: false
      });
    });

    it('throws on an invalid regex pattern', () => {
      expect(() => selectActiveSprint(sprints, '[unclosed')).toThrow('Invalid --sprint-pattern regex');
    });
  });

  describe('getActiveSprintId', () => {
    it('returns null without calling JIRA when boardId is missing', async () => {
      const service = { getActiveSprints: vi.fn() };
      expect(await getActiveSprintId('inst-1', undefined, { service })).toBeNull();
      expect(service.getActiveSprints).not.toHaveBeenCalled();
    });

    it('fetches active sprints and applies sprintPattern', async () => {
      const service = {
        getActiveSprints: vi.fn().mockResolvedValue([
          { id: 1, name: 'Kanban' },
          { id: 2, name: 'Sprint 99' }
        ])
      };
      const id = await getActiveSprintId('inst-1', 'board-7', {
        sprintPattern: '^Sprint \\d+',
        service
      });
      expect(id).toBe(2);
      expect(service.getActiveSprints).toHaveBeenCalledWith('inst-1', 'board-7');
    });
  });

  describe('resolveEpic', () => {
    it('returns direct JIRA epic keys without searching', async () => {
      const service = { searchEpics: vi.fn() };
      expect(await resolveEpic('inst-1', 'PROJ', 'PROJ-123', service)).toBe('PROJ-123');
      expect(await resolveEpic('inst-1', 'PROJ', 'APP_2-99', service)).toBe('APP_2-99');
      expect(service.searchEpics).not.toHaveBeenCalled();
    });

    it('searches JIRA epics by name and throws when no epic matches', async () => {
      const service = {
        searchEpics: vi.fn()
          .mockResolvedValueOnce([{ key: 'PROJ-10', summary: 'Auth refactor' }])
          .mockResolvedValueOnce([])
      };

      expect(await resolveEpic('inst-1', 'PROJ', 'auth refactor', service)).toBe('PROJ-10');
      await expect(resolveEpic('inst-1', 'PROJ', 'nonexistent', service))
        .rejects.toThrow('No epics found matching "nonexistent"');
    });
  });

  describe('main', () => {
    it('creates a ticket via the injected JIRA service using app config and CLI overrides', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue({
        name: 'my-app',
        jira: {
          enabled: true,
          instanceId: 'inst-1',
          projectKey: 'PROJ',
          boardId: '42',
          issueType: 'Story',
          labels: ['frontend'],
          assignee: 'default-user'
        }
      });
      const service = {
        getActiveSprints: vi.fn().mockResolvedValue([{ id: 77, name: 'Sprint 12' }]),
        searchEpics: vi.fn(),
        createTicket: vi.fn().mockResolvedValue({
          success: true,
          ticketId: 'PROJ-500',
          url: 'https://jira.example.com/browse/PROJ-500',
          sprint: { id: 77, assigned: true, error: null }
        })
      };

      const result = await main(
        ['--app', 'my-app', '--summary', 'Build dashboard', '--points', '3', '--epic', 'PROJ-10'],
        { loadAppConfig, service }
      );

      expect(result.ticketId).toBe('PROJ-500');
      expect(service.createTicket).toHaveBeenCalledWith('inst-1', {
        projectKey: 'PROJ',
        summary: 'Build dashboard',
        description: 'Build dashboard',
        issueType: 'Story',
        assignee: 'default-user',
        storyPoints: 3,
        epicKey: 'PROJ-10',
        labels: ['frontend'],
        sprintId: 77
      });
    });

    it('rejects when ticket creation succeeds but post-create sprint assignment fails', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue({
        name: 'my-app',
        jira: {
          enabled: true,
          instanceId: 'inst-1',
          projectKey: 'PROJ',
          boardId: '42'
        }
      });
      const service = {
        getActiveSprints: vi.fn().mockResolvedValue([{ id: 77, name: 'Sprint 12' }]),
        searchEpics: vi.fn(),
        createTicket: vi.fn().mockResolvedValue({
          success: true,
          ticketId: 'PROJ-501',
          url: 'https://jira.example.com/browse/PROJ-501',
          sprint: { id: 77, assigned: false, error: 'Sprint closed' }
        })
      };

      await expect(
        main(['--app', 'my-app', '--summary', 'Unsprinted ticket'], { loadAppConfig, service })
      ).rejects.toThrow('Ticket PROJ-501 was created, but could not be added to sprint 77: Sprint closed');
    });

    it('rejects before creating a ticket when --sprint is explicitly requested but no active sprint exists', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue({
        name: 'my-app',
        jira: { enabled: true, instanceId: 'inst-1', projectKey: 'PROJ', boardId: '42' }
      });
      const service = {
        getActiveSprints: vi.fn().mockResolvedValue([]),
        createTicket: vi.fn()
      };

      await expect(
        main(['--app', 'my-app', '--summary', 'Needs sprint', '--sprint'], { loadAppConfig, service })
      ).rejects.toThrow('--sprint was explicitly requested, but no active sprints found on board 42');
      expect(service.createTicket).not.toHaveBeenCalled();
    });

    it('requires --app and --summary', async () => {
      await expect(main(['--app', 'my-app'])).rejects.toThrow('--app and --summary are required');
    });
  });

  describe('CLI entrypoint', () => {
    it('prints placeholder-only usage via --help without dynamic filesystem import failures', () => {
      const out = execFileSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf-8' });
      expect(out.trim()).toBe(USAGE.trim());
      expect(out).toContain('PROJ-123');
    });
  });
});

import { execFileSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it, vi } from 'vitest';
import {
  USAGE,
  buildUpdateFields,
  main,
  parseArgs
} from './jira-update-ticket.js';

const SCRIPT_PATH = join(dirname(fileURLToPath(import.meta.url)), 'jira-update-ticket.js');

describe('jira-update-ticket', () => {
  describe('parseArgs', () => {
    it('parses field, comment, label, transition, and delete options', () => {
      expect(parseArgs([
        '--app', 'my-app',
        '--ticket', 'PROJ-123',
        '--summary', 'Updated summary',
        '--description', 'Updated body',
        '--comment', 'Ready for review',
        '--points', '0',
        '--points-field', 'customfield_99999',
        '--assignee', 'currentUser',
        '--labels', 'backend, api, , bug',
        '--transition', 'Done'
      ])).toEqual({
        app: 'my-app',
        ticket: 'PROJ-123',
        summary: 'Updated summary',
        description: 'Updated body',
        comment: 'Ready for review',
        points: 0,
        pointsField: 'customfield_99999',
        assignee: 'currentUser',
        labels: ['backend', 'api', 'bug'],
        transition: 'Done'
      });

      expect(parseArgs(['--labels', ''])).toEqual({ labels: [] });
      expect(parseArgs(['--transitions'])).toEqual({ listTransitions: true });
      expect(parseArgs(['--delete'])).toEqual({ delete: true });
      expect(parseArgs(['--help'])).toEqual({ help: true });
    });

    it('throws on missing values, invalid points, or unknown options', () => {
      expect(() => parseArgs(['--ticket'])).toThrow('Missing value for --ticket');
      expect(() => parseArgs(['--points', 'not-a-number'])).toThrow('Invalid --points value');
      expect(() => parseArgs(['--unknown'])).toThrow('Unknown option: --unknown');
    });
  });

  describe('buildUpdateFields', () => {
    it('delegates storyPoints and assignee to jiraService domain mapping by default', () => {
      expect(buildUpdateFields({
        summary: 'New title',
        description: 'Details',
        assignee: 'alice',
        labels: ['ui'],
        points: 0
      })).toEqual({
        summary: 'New title',
        description: 'Details',
        assignee: 'alice',
        labels: ['ui'],
        storyPoints: 0
      });
    });

    it('uses --points-field or app jira.storyPointsField when configured', () => {
      expect(buildUpdateFields({ points: 3, pointsField: 'customfield_20001' })).toEqual({
        customfield_20001: 3
      });
      expect(buildUpdateFields({ points: 5 }, { storyPointsField: 'customfield_20002' })).toEqual({
        customfield_20002: 5
      });
    });
  });

  describe('main', () => {
    const mockApp = {
      name: 'my-app',
      jira: { enabled: true, instanceId: 'inst-1', projectKey: 'PROJ' }
    };

    it('updates fields, adds comment, and resolves named transition', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue(mockApp);
      const service = {
        updateTicket: vi.fn().mockResolvedValue({
          ticketId: 'PROJ-123',
          url: 'https://jira.example.com/browse/PROJ-123'
        }),
        addComment: vi.fn().mockResolvedValue({ success: true }),
        getTransitions: vi.fn().mockResolvedValue([
          { id: '31', name: 'In Progress', to: 'In Progress' },
          { id: '41', name: 'Done', to: 'Done' }
        ]),
        transitionTicket: vi.fn().mockResolvedValue({ success: true })
      };

      await main(
        [
          '--app', 'my-app',
          '--ticket', 'PROJ-123',
          '--points', '2',
          '--comment', 'Shipped',
          '--transition', 'done'
        ],
        { loadAppConfig, service }
      );

      expect(service.updateTicket).toHaveBeenCalledWith('inst-1', 'PROJ-123', { storyPoints: 2 });
      expect(service.addComment).toHaveBeenCalledWith('inst-1', 'PROJ-123', 'Shipped');
      expect(service.transitionTicket).toHaveBeenCalledWith('inst-1', 'PROJ-123', '41');
    });

    it('passes numeric transition IDs directly without fetching transitions', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue(mockApp);
      const service = {
        getTransitions: vi.fn(),
        transitionTicket: vi.fn().mockResolvedValue({ success: true })
      };

      await main(
        ['--app', 'my-app', '--ticket', 'PROJ-123', '--transition', '41'],
        { loadAppConfig, service }
      );

      expect(service.getTransitions).not.toHaveBeenCalled();
      expect(service.transitionTicket).toHaveBeenCalledWith('inst-1', 'PROJ-123', '41');
    });

    it('lists transitions and deletes tickets when requested', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue(mockApp);
      const service = {
        getTransitions: vi.fn().mockResolvedValue([{ id: '11', name: 'Start', to: 'In Progress' }]),
        deleteTicket: vi.fn().mockResolvedValue({ success: true })
      };

      await main(['--app', 'my-app', '--ticket', 'PROJ-123', '--transitions'], { loadAppConfig, service });
      expect(service.getTransitions).toHaveBeenCalledWith('inst-1', 'PROJ-123');

      await main(['--app', 'my-app', '--ticket', 'PROJ-123', '--delete'], { loadAppConfig, service });
      expect(service.deleteTicket).toHaveBeenCalledWith('inst-1', 'PROJ-123');
    });

    it('rejects unknown transitions, missing args, and no-op updates', async () => {
      const loadAppConfig = vi.fn().mockResolvedValue(mockApp);
      const service = {
        getTransitions: vi.fn().mockResolvedValue([{ id: '41', name: 'Done' }])
      };

      await expect(main(['--app', 'my-app'], { loadAppConfig, service }))
        .rejects.toThrow('--app and --ticket are required');

      await expect(main(['--app', 'my-app', '--ticket', 'PROJ-123'], { loadAppConfig, service }))
        .rejects.toThrow('Nothing to update');

      await expect(
        main(['--app', 'my-app', '--ticket', 'PROJ-123', '--transition', 'Missing'], { loadAppConfig, service })
      ).rejects.toThrow('Transition "Missing" not found');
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

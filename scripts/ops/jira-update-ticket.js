#!/usr/bin/env node
/**
 * CLI: Update a JIRA ticket using PortOS JIRA service
 *
 * Usage:
 *   node scripts/ops/jira-update-ticket.js --app <appName> --ticket PROJ-123 [options]
 *
 * Options:
 *   --app           App name (looks up JIRA config from apps.json)
 *   --ticket        Ticket key (e.g. PROJ-123) (required)
 *   --summary       Update ticket summary/title
 *   --description   Update ticket description
 *   --comment       Add a comment to the ticket
 *   --points        Update story points
 *   --points-field  Override JIRA story-points custom field ID (default: instance config)
 *   --assignee      Update assignee
 *   --labels        Update labels (comma-separated)
 *   --transition    Transition ticket status (name like "In Review", "Done", or numeric ID)
 *   --transitions   List available transitions for the ticket
 *   --delete        Delete the ticket
 *
 * Examples:
 *   node scripts/ops/jira-update-ticket.js --app my-app --ticket PROJ-123 --summary "New title"
 *   node scripts/ops/jira-update-ticket.js --app my-app --ticket PROJ-123 --comment "Ready for review"
 *   node scripts/ops/jira-update-ticket.js --app my-app --ticket PROJ-123 --transitions
 *   node scripts/ops/jira-update-ticket.js --app my-app --ticket PROJ-123 --transition "Done"
 *   node scripts/ops/jira-update-ticket.js --app my-app --ticket PROJ-123 --delete
 */

import * as jiraService from '../../server/services/jira.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { loadAppConfig, parsePoints, requireFlagValue } from '../lib/jiraOps.js';

export const USAGE = `Usage: node scripts/ops/jira-update-ticket.js --app <name> --ticket <key> [options]
  --app           App name (required, looks up JIRA config)
  --ticket        Ticket key, e.g. PROJ-123 (required)
  --summary       Update ticket title
  --description   Update ticket description
  --comment       Add a comment to the ticket
  --points        Update story points
  --points-field  Override story-points custom field ID (default: instance config)
  --assignee      Update assignee
  --labels        Update labels (comma-separated)
  --transition    Move ticket to status (name like "Done" or numeric ID)
  --transitions   List available transitions for the ticket
  --delete        Delete the ticket`;

export function parseArgs(argv = process.argv.slice(2)) {
  const parsed = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextValue = (flag) => {
      const res = requireFlagValue(argv, i, flag);
      i = res.nextIndex;
      return res.value;
    };
    switch (arg) {
      case '--app': parsed.app = nextValue('--app'); break;
      case '--ticket': parsed.ticket = nextValue('--ticket'); break;
      case '--summary': parsed.summary = nextValue('--summary'); break;
      case '--description': parsed.description = nextValue('--description'); break;
      case '--comment': parsed.comment = nextValue('--comment'); break;
      case '--points': parsed.points = parsePoints(nextValue('--points')); break;
      case '--points-field': parsed.pointsField = nextValue('--points-field'); break;
      case '--assignee': parsed.assignee = nextValue('--assignee'); break;
      case '--labels': parsed.labels = nextValue('--labels').split(',').map(label => label.trim()).filter(Boolean); break;
      case '--transition': parsed.transition = nextValue('--transition'); break;
      case '--transitions': parsed.listTransitions = true; break;
      case '--delete': parsed.delete = true; break;
      case '--help':
      case '-h':
        return { help: true };
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  return parsed;
}

export function buildUpdateFields(args) {
  const fields = {};
  if (args.summary !== undefined) fields.summary = args.summary;
  if (args.description !== undefined) fields.description = args.description;
  if (args.assignee !== undefined) fields.assignee = args.assignee;
  if (args.labels !== undefined) fields.labels = args.labels;
  if (args.points !== undefined) {
    if (args.pointsField) {
      fields[args.pointsField] = args.points;
    } else {
      // The service maps this onto the instance's configured story-points field.
      fields.storyPoints = args.points;
    }
  }
  return fields;
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(USAGE);
    return;
  }

  if (!args.app || !args.ticket) {
    throw new Error('--app and --ticket are required. Use --help for usage.');
  }

  const service = deps.service || jiraService;
  const loadApp = deps.loadAppConfig || loadAppConfig;
  const app = await loadApp(args.app);
  const jira = app.jira;

  // List available transitions
  if (args.listTransitions) {
    const transitions = await service.getTransitions(jira.instanceId, args.ticket);
    console.log(`📋 Available transitions for ${args.ticket}:`);
    for (const t of transitions) {
      console.log(`  ${t.id} → ${t.name}${t.to ? ` (to: ${t.to})` : ''}`);
    }
    return;
  }

  // Delete ticket
  if (args.delete) {
    console.log(`🗑️  Deleting ${args.ticket}...`);
    await service.deleteTicket(jira.instanceId, args.ticket);
    console.log(`✅ ${args.ticket} deleted`);
    return;
  }

  const fields = buildUpdateFields(args);
  const hasFieldUpdates = Object.keys(fields).length > 0;
  const hasComment = !!args.comment;
  const hasTransition = !!args.transition;

  if (!hasFieldUpdates && !hasComment && !hasTransition) {
    throw new Error('Nothing to update. Provide at least one of: --summary, --description, --comment, --points, --assignee, --labels, --transition, --delete, --transitions');
  }

  // Update fields
  if (hasFieldUpdates) {
    const updatedFields = Object.keys(fields).join(', ');
    console.log(`✏️  Updating ${args.ticket} (${updatedFields})...`);
    const result = await service.updateTicket(jira.instanceId, args.ticket, fields);
    console.log(`✅ ${result.ticketId} updated — ${result.url}`);
  }

  // Add comment
  if (hasComment) {
    console.log(`💬 Adding comment to ${args.ticket}...`);
    await service.addComment(jira.instanceId, args.ticket, args.comment);
    console.log(`✅ Comment added to ${args.ticket}`);
  }

  // Transition ticket
  if (hasTransition) {
    // Resolve transition by name or use as numeric ID
    let transitionId = args.transition;
    if (!/^\d+$/.test(transitionId)) {
      const transitions = await service.getTransitions(jira.instanceId, args.ticket);
      const match = transitions.find(t => t.name.toLowerCase() === transitionId.toLowerCase());
      if (!match) {
        const available = transitions.map(t => `"${t.name}" (${t.id})`).join(', ');
        throw new Error(`Transition "${transitionId}" not found. Available: ${available}`);
      }
      transitionId = match.id;
    }
    console.log(`🔄 Transitioning ${args.ticket} → ${args.transition}...`);
    await service.transitionTicket(jira.instanceId, args.ticket, transitionId);
    console.log(`✅ ${args.ticket} transitioned to ${args.transition}`);
  }
}

if (isDirectlyInvoked(import.meta.url)) {
  main().catch(err => {
    console.error(`❌ jira update ticket: ${err.message}`);
    process.exit(1);
  });
}

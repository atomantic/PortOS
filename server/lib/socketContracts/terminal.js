/** Terminal session and streamed process-log Socket.IO contracts. */

import { input, output, shape, signal } from './shared.js';
import {
  itermInputSchema,
  itermSessionRefSchema,
  logsSubscribeSchema,
  logsUnsubscribeSchema,
  shellAttachSchema,
  shellCdSchema,
  shellInputSchema,
  shellResizeSchema,
  shellStartOptionsSchema,
  shellStopSchema,
} from '../socketValidation.js';

export const TERMINAL_SOCKET_CONTRACTS = {
  'iterm:attach': input(itermSessionRefSchema, 'Start viewing one live iTerm2 session.'),
  'iterm:detach': input(itermSessionRefSchema, 'Stop viewing one live iTerm2 session.'),
  'iterm:input': input(itermInputSchema, 'Type bytes into one live iTerm2 session.'),
  'logs:subscribe': input(logsSubscribeSchema, 'Subscribe to a bounded process-log tail.'),
  'logs:unsubscribe': input(logsUnsubscribeSchema, 'Release one process-log subscription or all legacy subscriptions.'),
  'shell:attach': input(shellAttachSchema, 'Attach this socket to an existing terminal session.'),
  'shell:cd': input(shellCdSchema, 'Change an existing terminal session directory.'),
  'shell:input': input(shellInputSchema, 'Write bytes to an existing terminal session.'),
  'shell:resize': input(shellResizeSchema, 'Resize an existing terminal session.'),
  'shell:stop': input(shellStopSchema, 'Stop an existing terminal session.'),
  'shell:start': input(shellStartOptionsSchema, 'Open a terminal session, optionally in a directory, running a command or launching a provider TUI.'),
  'shell:list': signal('List terminal sessions and subscribe this socket to session list changes.'),
  'shell:release-views': signal('Release every live agent run this socket was viewing through the shell.'),
  'shell:started': output('A terminal session was created for this socket.', shape({ sessionId: { type: 'string' } }, ['sessionId'])),
  'shell:attached': output('The session is attached to this socket, with its rendered scrollback.', shape({
    sessionId: { type: 'string' }, bufferedOutput: { type: 'string' },
  }, ['sessionId'])),
  'shell:detached': output('Another socket took over this session.', shape({
    sessionId: { type: 'string' }, reason: { type: 'string' },
  }, ['sessionId', 'reason'])),
  'shell:output': output('Terminal output bytes decoded as text.', shape({
    sessionId: { type: 'string' }, data: { type: 'string' },
  }, ['sessionId', 'data'])),
  'shell:exit': output('The session process exited.', shape({
    sessionId: { type: 'string' }, code: { type: ['integer', 'null'] },
  }, ['sessionId'])),
  'shell:error': output('A shell request failed; `sessionId` is present when it concerned one session.', shape({
    error: { type: 'string' }, sessionId: { type: 'string' },
  }, ['error'])),
  'shell:sessions': output('Recipient-relative list of terminal sessions and live agent runs.', {
    type: 'array',
    items: shape({
      sessionId: { type: 'string' }, cwd: { type: ['string', 'null'] }, createdAt: { type: ['number', 'string', 'null'] },
      label: { type: ['string', 'null'] }, kind: { type: ['string', 'null'] }, agentId: { type: ['string', 'null'] },
      command: { type: ['string', 'null'] }, executionOptions: { type: 'object' },
      external: { type: 'boolean' }, awaitingInput: { type: 'boolean' },
      attached: { type: 'boolean', description: 'True when bound to a different socket than the recipient.' },
    }, ['sessionId', 'external', 'awaitingInput', 'attached']),
  }),
};

import { resolveSplashHarnessContext } from '../lib/splashHarnessLaunch.js';
import { homedir } from 'node:os';
import { EXECUTION_OPTIONS_ERROR } from '../lib/executionOptions.js';
import * as shellService from '../services/shell.js';
import { getProviderById } from '../services/provider/providers.js';
import { prepareExecutionOptions } from '../lib/provider/providerExecutionOptions.js';
import { prepareTuiShellLaunch } from '../lib/tuiShellLaunch.js';
import {
  shellAttachSchema,
  shellCdSchema,
  shellInputSchema,
  shellResizeSchema,
  shellStartSchema,
  shellStopSchema,
  validateSocketData
} from '../lib/socketValidation.js';

export const detachShellSocket = (socket) => shellService.detachSocketSessions(socket);

const isSocketClosed = (socket) => Boolean(socket.disconnected || socket.connected === false);

export const registerShellHandlers = (socket, _io) => {
  // `providerId` is the AI Providers page's "Launch in Shell" path. The client
  // sends only the ID and the server resolves the command and secret-bearing
  // environment, preventing both backend drift and client-selected commands.
  socket.on('shell:start', async (rawOptions) => {
    const options = validateSocketData(shellStartSchema, rawOptions, socket, 'shell:start');
    if (options === null) return;
    try {
      const cwd = options?.cwd || homedir();
      const providerId = typeof options?.providerId === 'string' ? options.providerId : null;
      let initialCommand = options?.initialCommand || undefined;
      let env;
      let executionOptions;
      if (providerId) {
        let provider = await getProviderById(providerId).catch(() => null);
        if (isSocketClosed(socket)) return;
        if (provider) {
          const prepared = await prepareExecutionOptions(provider, provider.defaultModel, undefined, 'run', { cwd });
          if (isSocketClosed(socket)) return;
          provider = prepared.provider;
          if (Object.keys(prepared.attribution.requested).length) executionOptions = prepared.attribution;
        }
        const harness = await resolveSplashHarnessContext(provider);
        if (isSocketClosed(socket)) return;
        const launch = await prepareTuiShellLaunch(harness, cwd);
        if (isSocketClosed(socket)) return;
        if (!launch) {
          socket.emit('shell:error', { error: `Provider '${providerId}' is not a launchable TUI provider` });
          return;
        }
        initialCommand = launch.commandLine;
        env = launch.env;
      }
      if (isSocketClosed(socket)) return;
      // The service injects the command only after a shell round-trip proves it
      // can run commands; a fixed timer here races slow interactive shells.
      const sessionId = shellService.createShellSession(socket, {
        cwd, env,
        ...(initialCommand ? { initialCommand, waitForPromptReady: true } : {}),
        ...(executionOptions ? { executionOptions } : {}),
      });
      if (sessionId) {
        socket.emit('shell:started', { sessionId });
      } else {
        socket.emit('shell:error', { error: 'Failed to create shell session' });
      }
    } catch (err) {
      const message = err?.message ?? String(err);
      if (err.code === EXECUTION_OPTIONS_ERROR) console.log(`🚫 Shell execution option refused: ${message}`);
      else console.error(`❌ Socket handler error [shell:start]: ${message}`);
      socket.emit('shell:error', { error: message });
    }
  });

  socket.on('shell:attach', (rawData) => {
    const validated = validateSocketData(shellAttachSchema, rawData, socket, 'shell:attach');
    if (!validated) return;
    const result = shellService.attachSession(validated.sessionId, socket, { claim: validated.claim });
    if (result?.claimRejected) {
      socket.emit('shell:error', { error: 'Session attached to another client', sessionId: validated.sessionId });
    } else if (result) {
      socket.emit('shell:attached', result);
    } else {
      socket.emit('shell:error', { error: 'Session not found', sessionId: validated.sessionId });
    }
  });

  socket.on('shell:list', () => {
    shellService.subscribeSessionList(socket);
    socket.emit('shell:sessions', shellService.listAllSessions(socket));
  });

  socket.on('shell:input', (rawData) => {
    const validated = validateSocketData(shellInputSchema, rawData, socket, 'shell:input');
    if (!validated) return;
    if (!shellService.writeToSession(validated.sessionId, validated.data, { operatorInput: true })) {
      socket.emit('shell:error', { sessionId: validated.sessionId, error: 'Session not found' });
    }
  });

  // The client picks a folder; the server renders the command for the shell
  // actually backing the session, including Windows cmd.exe sessions.
  socket.on('shell:cd', (rawData) => {
    const validated = validateSocketData(shellCdSchema, rawData, socket, 'shell:cd');
    if (!validated) return;
    if (!shellService.changeSessionDirectory(validated.sessionId, validated.path)) {
      const isRun = shellService.getSession(validated.sessionId)?.external;
      socket.emit('shell:error', {
        sessionId: validated.sessionId,
        error: isRun ? 'This is a live agent run, not a shell — cd is unavailable here' : 'Session not found'
      });
    }
  });

  socket.on('shell:resize', (rawData) => {
    const validated = validateSocketData(shellResizeSchema, rawData, socket, 'shell:resize');
    if (!validated) return;
    if (!shellService.resizeSession(validated.sessionId, validated.cols, validated.rows)) {
      socket.emit('shell:error', { sessionId: validated.sessionId, error: 'Session not found or resize failed' });
    }
  });

  socket.on('shell:stop', (rawData) => {
    const validated = validateSocketData(shellStopSchema, rawData, socket, 'shell:stop');
    if (!validated) return;
    shellService.killSession(validated.sessionId);
  });

  socket.on('shell:release-views', () => {
    shellService.releaseExternalViewsForSocket(socket);
  });
};

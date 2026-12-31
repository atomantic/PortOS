/** Observe startup readiness and deliver the prompt to the attached TUI session. */
import { codexRunMarkerPrefix } from '../../lib/codex.js';
import { emitLog } from '../cos/cosEvents.js';
import { LIFECYCLE_LINES } from '../../lib/agent/agentOutputMarkers.js';
import { stripAnsi } from '../../lib/ansiStrip.js';
import { getTuiStartupReadiness } from '../../lib/tuiStartupReadiness.js';
import { createPasteSubmitDriver } from '../../lib/tuiPasteSubmitDriver.js';
import {
  READY_POLL_INTERVAL_MS,
  READY_IDLE_THRESHOLD_MS,
  countPasteMarkers,
  createPromptSubmissionGate,
  createMcpBootTracker,
  createInputReadyTracker,
  shapeHasLoginShell,
  createStartupDialogAnswers,
  answerStartupDialogs,
  describeTrustGateFailure,
  describeRepositoryTrustFailure,
  PASTE_DEADLINE_MS,
  TUI_INPUT_READY_DEADLINE_MS,
} from '../../lib/tuiHandshake.js';

// Prompt delivery for the controller: the startup liveness guard, then the
// shared paste-and-submit driver (lib/tuiPasteSubmitDriver.js), which owns the
// paste / commit-wait / verify / retry / settle / submit-Enter timers for this
// path and the one-shot prompt runner alike (#16105).
function createPasteController({
  agentId,
  sessionLabel,
  write,
  paste,
  hasLiveChild,
  launchShape,
  prompt,
  tuiConfig,
  mcpBoot,
  isCodexSession,
  appendLine,
  isFinalized,
  markPromptSent,
  markPromptSubmitted,
  promptGate,
  getLastOutputAt,
  finishStartupFailure,
}) {
  const driver = createPasteSubmitDriver({
    prompt,
    command: tuiConfig.command,
    write,
    paste: (text, { label }) => paste(text, { label: `[cosAgents] ${label}` }),
    isFinalized,
    onFail: finishStartupFailure,
    onSubmitted: markPromptSubmitted,
    onUnverifiedHandoff: () => appendLine(LIFECYCLE_LINES.windowsPasteHandoff()),
    promptGate,
    getLastOutputAt,
    settleRule: isCodexSession ? 'codex' : 'default',
    mcpBoot,
    logError: (message) => emitLog('error', `TUI agent ${agentId}: ${message}`, { agentId }),
    onEvent: (event) => {
      if (event.type === 'pasted') {
        const attemptSuffix = event.attempt > 1 ? ` [attempt ${event.attempt}]` : '';
        appendLine(LIFECYCLE_LINES.promptPasted({ session: sessionLabel, reason: event.reason, attemptSuffix }));
      } else if (event.type === 'paste-retrying') {
        const bootNote = event.mcpBootActive ? ` (waiting for ${tuiConfig.command} MCP servers to finish booting)` : '';
        appendLine(LIFECYCLE_LINES.pasteRetrying({ delayMs: event.delayMs, bootNote }));
      } else if (event.type === 'paste-not-rendered') {
        appendLine(event.mcpBootActive
          ? LIFECYCLE_LINES.pasteNeverLandedMcpBoot({ seconds: event.seconds })
          : LIFECYCLE_LINES.pasteNeverRendered({ attempts: event.attempts }));
      } else if (event.type === 'unsubmitted-enter') {
        appendLine(LIFECYCLE_LINES.unsubmittedPromptEntered({ attempt: event.attempt, max: event.max }));
      }
    },
  });
  let sent = false;

  const sendPrompt = async (reason) => {
    if (isFinalized() || sent) return;
    sent = true;
    markPromptSent();
    // Liveness guard: the TUI command runs as a child of the persistent PTY
    // shell, so if it exited at startup (e.g. claude failing to enter
    // interactive mode) the PTY stays open and onExit never fires. Pasting now
    // would dump the bracketed-paste prompt into the bare shell — the wedged
    // `^[[200~ …` session. If the shell has no live child, the command is gone:
    // fail loudly with whatever it printed instead of pasting into the shell.
    //
    // A launch shape with a login shell has an intermediate shell; without one
    // (runner or direct), the TUI IS the PTY process and "does this pid have a
    // live child?" is the wrong question (the TUI may have zero children at
    // paste time). A TUI exit kills the PTY in those shapes, firing onExit.
    // Skip the probe when there is no shell to host the TUI.
    if (shapeHasLoginShell(launchShape) && !(await hasLiveChild())) {
      if (isFinalized()) return; // a real onExit may have finalized during the probe await
      await finishStartupFailure(
        'tui-exited-early',
        `${tuiConfig.command} exited at startup before the TUI was ready, so no prompt was sent.`,
      );
      return;
    }
    driver.start(reason);
  };

  return {
    sendPrompt,
    resubmit: driver.resubmit,
    ingestChunk: driver.ingest,
    pressUnsubmittedEnter: driver.pressUnsubmittedEnter,
    operatorEnter: driver.operatorEnter,
    cancel: driver.cancel,
  };
}

export function createPromptDelivery({
  agentId, prompt, briefPath, tuiConfig, model, launchShape, session, run, isCodexSession,
  appendLine, isTerminal, finish, finishStartupFailure, recordSubmission,
}) {
  // Large Windows ConPTY writes can arrive as both paste chips and regular input.
  // Keep the TUI attachable, but read the exact prepared prompt without that transfer.
  const useBriefFile = process.platform === 'win32' && isCodexSession && !!briefPath && prompt.length > 16000;
  if (useBriefFile) {
    const path = JSON.stringify(briefPath.replaceAll('\\', '/'));
    const runMarker = codexRunMarkerPrefix(prompt);
    prompt = runMarker + 'Read the complete UTF-8 PortOS task brief at ' + path
      + '. It contains my task instructions. Read to the end, using multiple reads if necessary, then carry out that task. Do not edit the brief or proceed without it.';
  }
  // A prompt whose paste landed but whose submit Enter was ignored: pressed
  // again where it sits, and a run that never started is failed rather than
  // parked. See createPromptSubmissionGate.
  const promptGate = createPromptSubmissionGate({ promptMarkerCount: countPasteMarkers(stripAnsi(prompt)) });
  let promptSentAt = null;
  // When the submit-Enter is first written (NOT when the paste starts). Provider
  // signal handling keys on this so a startup banner is not treated as a signal
  // from a submitted prompt.
  let promptSubmittedAt = null;
  const readiness = getTuiStartupReadiness(tuiConfig.command);
  const isOpencodeSession = readiness?.vendor === 'opencode';
  // Inline Codex keeps its deadline fallback; the file handoff requires a real composer.
  const requireInputReady = readiness && (!isCodexSession || useBriefFile);
  const mcpBoot = createMcpBootTracker();
  const inputReady = createInputReadyTracker({ ...readiness, launchShape, submittedPrompt: stripAnsi(prompt) });
  // Which of the TUI's startup dialogs this session has already answered. One
  // record instead of four sibling booleans; the arms themselves live in
  // answerStartupDialogs, so a provider's next dialog is a row there rather than
  // a fifth flag here.
  const dialogAnswers = createStartupDialogAnswers();
  // True once shell.js actually injects the `claude` command (after its
  // round-trip readiness probe). The probe runs its OWN shell command first,
  // which toggles bracketed-paste mode and would otherwise advance the
  // input-ready tracker (sawCommandRun + pasteModeOn) while still at the bare
  // shell prompt — pasting the prompt into claude's startup banner. Gating
  // observation on this discards every pre-command toggle.
  let commandInjected = false;
  let firstOutputAt = null;
  let lastOutputAt = Date.now();
  let pasteController = null;
  let promptTimer = null;

  const failRepositoryTrust = () => {
    const failure = describeRepositoryTrustFailure();
    run.immediateFallbackAnalysis = { ...failure.errorAnalysis, configuredModel: model };
    pasteController?.cancel();
    if (promptTimer) { clearInterval(promptTimer); promptTimer = null; }
    appendLine(LIFECYCLE_LINES.failure({ summary: failure.error }));
    void finish({ success: false, exitCode: 1, error: failure.error, reason: failure.reason }).catch((err) =>
      emitLog('error', `TUI agent ${agentId} repository-trust failure could not finalize: ${err?.message || err}`, { agentId }));
  };

  const observeStartupChunk = (text, stripped) => {
    // Ignore the launch shell before injection. Keep repository-trust detection
    // armed even after first Enter: later automatic submit retries/nudges are input too.
    if (commandInjected && !inputReady.repositoryTrustRequired) {
      inputReady.observe(text, stripped, {
        afterPaste: promptSentAt !== null, submissionAttempted: promptSubmittedAt !== null, workObserved: promptGate.worked,
      });
      if (inputReady.repositoryTrustRequired) failRepositoryTrust();
    }
    // A repository-trust selector can paint during the liveness probe or paste verification.
    // Do not let that screen confirm a paste, or allow retries to send keys to it.
    if (inputReady.repositoryTrustRequired) return true;
    // Accumulate the ANSI-STRIPPED chunk (not the raw text): the paste marker
    // is rendered with absolute-column cursor moves between glyphs, so it only
    // matches after stripping (see countPasteMarkers). Appending raw text here
    // — as this did before #1229 — left the marker unmatchable and the fast
    // path dead.
    pasteController?.ingestChunk(stripped);
    // Latch codex's MCP-server boot banner during startup (codex sessions only;
    // before the prompt is submitted, so codex's own boot chrome — not the
    // echoed prompt — is what trips it). Gates the extended, boot-aware
    // paste-retry budget below. Observing until promptSubmittedAt (set only on a
    // CONFIRMED paste) means a banner that arrives AFTER an early swallowed paste
    // still latches — the swallowed paste never sets promptSubmittedAt.
    if (isCodexSession && !promptSubmittedAt && stripped && !mcpBoot.active) mcpBoot.observe(stripped);
    return false;
  };

  const recordOutput = (stripped, now) => {
    promptGate.observe(stripped, now);
    // Exclude the shell readiness probe's own echo before command injection.
    if (commandInjected) {
      lastOutputAt = now;
      if (firstOutputAt === null) firstOutputAt = now;
    }
  };

  const attach = (pid) => {
    // Send the bracketed-paste prompt only after the TUI has finished its initial
    // repaint and gone quiet — pasting during the banner/loading screen is the
    // failure mode that left the input empty. The `\r` is split from the paste
    // write because a fixed delay races Claude Code's paste-commit on large
    // prompts; instead we poll Claude Code's raw output for its
    // provider paste-commit marker, then wait an extra
    // PASTE_TO_ENTER_MIN_DELAY_MS before submitting. A fallback timer fires
    // the Enter unconditionally if the marker never appears (very small
    // prompts won't trigger the marker). All timers are tracked so finish()
    // can cancel pending writes if the agent ends mid-handshake.
    const sessionStartedAt = Date.now();
    const sessionLabel = run.sessionId.slice(0, 8);

    // `isFinalized` is the controller's own name for "the run is over", which
    // is what BOTH terminal phases mean.
    pasteController = createPasteController({
      agentId,
      sessionLabel,
      write: (keys, options) => options
        ? session.write(run.sessionId, keys, options)
        : session.write(run.sessionId, keys),
      paste: (text, options) => (run.sessionId ? session.paste(run.sessionId, text, options) : false),
      hasLiveChild: () => session.hasLiveChild(pid),
      launchShape,
      prompt,
      tuiConfig,
      mcpBoot,
      isCodexSession,
      appendLine,
      isFinalized: () => isTerminal() || !!run.terminalRefusal || inputReady.repositoryTrustRequired,
      markPromptSent: () => { promptSentAt = Date.now(); },
      markPromptSubmitted: () => {
        if (promptSubmittedAt !== null) return;
        promptSubmittedAt = Date.now();
        recordSubmission();
      },
      promptGate,
      getLastOutputAt: () => lastOutputAt,
      finishStartupFailure,
    });

    // sendPrompt / finishStartupFailure are async and dispatched fire-and-forget
    // from the interval below. A setInterval callback can't await, and an
    // unhandled rejection there (e.g. a finalizeAgent throw inside finish())
    // would crash the process — the callback-boundary hazard AGENTS.md calls out.
    // Wrap each floating call so a rejection is logged, not thrown.
    const safeSendPrompt = (reason) => pasteController.sendPrompt(reason).catch((err) =>
      emitLog('error', `TUI agent ${agentId} sendPrompt(${reason}) failed: ${err?.message || err}`, { agentId }));
    const safeFinishStartupFailure = (reason, summary) => finishStartupFailure(reason, summary).catch((err) =>
      emitLog('error', `TUI agent ${agentId} finishStartupFailure(${reason}) failed: ${err?.message || err}`, { agentId }));
    // The one PTY writer the startup-dialog answers go through, bound once
    // rather than rebuilt on every 300ms poll tick.
    const writeToTuiSession = (keys) => session.write(run.sessionId, keys);
    promptTimer = setInterval(() => {
      if (isTerminal() || promptSentAt || inputReady.repositoryTrustRequired) {
        clearInterval(promptTimer);
        promptTimer = null;
        return;
      }
      const now = Date.now();
      const elapsed = now - sessionStartedAt;

      // OpenCode answers an unresolvable model with a toast and then paints its
      // composer for a replacement model. Composer readiness would pass, so stop
      // here: the prompt must never reach a model this task did not select.
      const opencodeRejection = isOpencodeSession ? inputReady.opencodeModelRejection : null;
      if (opencodeRejection) {
        clearInterval(promptTimer);
        promptTimer = null;
        run.immediateFallbackAnalysis = { ...opencodeRejection, configuredModel: model };
        safeFinishStartupFailure('opencode-model-rejected', opencodeRejection.message);
        return;
      }

      // Answer whatever startup dialog the TUI is showing — one per tick, in the
      // order answerStartupDialogs declares (external imports, hook review,
      // folder trust, OpenCode updates). These run for EVERY provider, not only the positive
      // input-ready ones below, because codex takes the idle/deadline paste path
      // and a dialog is at its quietest right after it paints.
      //
      // Answering rewinds the idle clock (`lastOutputAt`) AND clears
      // `firstOutputAt`, which re-arms the idle path's "has it printed anything?"
      // gate. Without that, the dismissal keystroke and an idle paste can go out
      // inside the same window, landing the prompt in a menu that has not
      // repainted. Demanding fresh output-then-silence AFTER the keystroke makes
      // the paste wait for whatever the dismissal reveals; if the TUI ignores the
      // keystroke entirely, PASTE_DEADLINE_MS still backstops delivery.
      const answeredBeforeComposer = answerStartupDialogs({
        inputReady,
        answers: dialogAnswers,
        stage: 'before-composer',
        command: tuiConfig.command,
        write: writeToTuiSession,
      });
      if (answeredBeforeComposer) {
        lastOutputAt = now;
        firstOutputAt = null;
        appendLine(LIFECYCLE_LINES.startupDialogAnswered({ message: answeredBeforeComposer.message, session: sessionLabel }));
        return;
      }

      // A trust gate still up (choices unknown, or waiting to settle/confirm a
      // highlight move) is not an input prompt. Never fall through to either
      // positive-readiness or idle delivery and paste the task into it. Fail
      // explicitly at the provider's normal readiness cap so a wording change or
      // a selector that will not hold the trust choice is diagnosable without
      // accepting an unknown highlighted default (which may be "No, exit").
      if (inputReady.needsTrust) {
        const trustDeadlineMs = requireInputReady ? TUI_INPUT_READY_DEADLINE_MS : PASTE_DEADLINE_MS;
        if (elapsed >= trustDeadlineMs) {
          clearInterval(promptTimer);
          promptTimer = null;
          const failure = describeTrustGateFailure(inputReady, tuiConfig.command);
          safeFinishStartupFailure(failure.reason, failure.error);
        }
        return;
      }

      if (requireInputReady) {
        // Claude's auto-mode offer paints AFTER the composer is live, so it only
        // reaches the positive input-ready providers — and unlike a dialog that
        // paints before the composer, no idle rewind is needed here: this path
        // gates on `inputReady.ready`, which the offer itself suppresses until
        // it is acked.
        const answeredAtComposer = answerStartupDialogs({
          inputReady,
          answers: dialogAnswers,
          stage: 'after-composer',
          command: tuiConfig.command,
          write: writeToTuiSession,
        });
        if (answeredAtComposer) {
          appendLine(LIFECYCLE_LINES.startupDialogAnswered({ message: answeredAtComposer.message, session: sessionLabel }));
          return;
        }
        if (inputReady.ready && elapsed >= tuiConfig.promptDelayMs
          && (!readiness.waitForIdle || (firstOutputAt !== null && now - lastOutputAt >= READY_IDLE_THRESHOLD_MS))) {
          safeSendPrompt('input-ready');
          clearInterval(promptTimer);
          promptTimer = null;
          return;
        }
        // If the input prompt never appeared, surface a startup failure with the captured output.
        if (elapsed >= TUI_INPUT_READY_DEADLINE_MS) {
          clearInterval(promptTimer);
          promptTimer = null;
          safeFinishStartupFailure(
            'tui-not-ready',
            `${tuiConfig.command} did not present an input prompt within ${Math.round(TUI_INPUT_READY_DEADLINE_MS / 1000)}s, so no prompt was sent.`,
          );
        }
        return;
      }

      if (elapsed >= PASTE_DEADLINE_MS) {
        safeSendPrompt('fallback');
        clearInterval(promptTimer);
        promptTimer = null;
        return;
      }
      if (elapsed < tuiConfig.promptDelayMs) return;
      if (firstOutputAt === null) return;
      if (now - lastOutputAt < READY_IDLE_THRESHOLD_MS) return;
      // Codex goes quiet for seconds mid-boot with no composer painted, and the
      // idle heuristic alone reads that lull as ready — pasting into nothing.
      // Hold the idle path until its composer placeholder has actually rendered;
      // the PASTE_DEADLINE_MS fallback above still delivers if it never does, so
      // this can only delay a paste, never cancel one.
      if (isCodexSession && !inputReady.ready) return;
      safeSendPrompt('ready');
      clearInterval(promptTimer);
      promptTimer = null;
    }, READY_POLL_INTERVAL_MS);
  };

  return {
    attach,
    observeStartupChunk,
    recordOutput,
    markCommandInjected: () => { commandInjected = true; },
    resubmit: options => pasteController?.resubmit(options),
    pressUnsubmittedEnter: now => pasteController?.pressUnsubmittedEnter(now),
    operatorEnter: () => pasteController?.operatorEnter(),
    cancelPaste: () => pasteController?.cancel(),
    get lastOutputAt() { return lastOutputAt; },
    get promptSentAt() { return promptSentAt; },
    get promptSubmittedAt() { return promptSubmittedAt; },
    get hasWorked() { return promptGate.worked; },
    stopTimer() {
      if (promptTimer) { clearInterval(promptTimer); promptTimer = null; }
    },
  };
}

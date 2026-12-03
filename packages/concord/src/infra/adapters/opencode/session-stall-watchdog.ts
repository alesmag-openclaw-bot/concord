import { UnexpectedStateError } from "../../../domain/exceptions/errors";
import type { Logger } from "../../../domain/ports/out/logger";
import { noopLogger } from "../../../domain/ports/out/logger";
import type { OpencodeEvent } from "./opencode-sdk-runner";

// An opencode agent run alternates between two phases:
//   1. waiting on the model (the LLM is producing the next turn), and
//   2. executing a tool the model requested (bash, edit, run-input, ...).
//
// When the model is temporarily unavailable (rate limit, overload, a dropped
// socket, a quota window), opencode itself waits and retries — the SAME logic
// the opencode CLI relies on to "wait for quota to resume" instead of giving
// up. A headless run should leverage that mechanism rather than fight it: if we
// abort the prompt and re-send it from scratch on our own short timer, we both
// discard opencode's in-flight retry state AND create a brand-new prompt that
// hits the same unavailable model — observed in production as a run that
// thrashes every 5 minutes for an hour and then times out anyway.
//
// So this watchdog NEVER aborts phase (1): a model-idle period past
// `modelIdleThresholdMs` only emits a heartbeat log so an operator can see the
// session is quiet, then reschedules. The prompt keeps running and lets
// opencode recover, exactly as the CLI would. The run's own AbortSignal (the
// 1h per-consumer run timeout) is the only thing that bounds a permanently
// dead model.
//
// Phase (2) is different: a running tool is exempt from the model-idle
// heartbeat, but NOT from a second, far longer `toolStallTimeoutMs`. If a tool
// has been in-flight (tool.called without a matching tool.success/tool.failed)
// and produced NO session activity for that long, the tool has hung (a bash
// command blocked on input, a deadlocked subagent, an MCP call that never
// returns). Re-sending the prompt while the opencode server may still be
// executing that tool is unsafe and pointless (the model would re-request it),
// so the watchdog DOES abort the attempt there with a ToolStreamStalledError,
// surfacing the hang as a fast, diagnosable failure instead of waiting out the
// run timeout.
//
// One in-flight tool is NOT a hang, however long it stays silent: the per-run
// ask_question tool blocks until a human submits the form, and opencode emits
// no session event while it waits. Observed in production as a scoping run
// that asked the operator a question and was killed 15 minutes later with
// "tool stream appeared stalled" while its form was still pending — the exact
// opposite of the run-input contract (a user may take up to a full day to
// answer; the execution clock is paused through PausableRunTimeout and the MCP
// timeout is sized to the input-wait bound). So the runner brackets every
// ask_question call with beginInputWait()/endInputWait(), and while an input
// wait is in progress this watchdog neither aborts nor accounts idle time. The
// run's own input-wait bound (RunInputTimeoutAbortReason) is what ends an
// unanswered question.
//
// A third silent phase is a BACKGROUND WORK wait. An agent may background a
// shell command (a test suite, a build) or launch subagents without waiting
// for them and end its turn to await their results. The tool that started the
// job completes immediately (tool.called is matched by tool.success), so no
// tool is in flight; OpenCode keeps the job running and, when it finishes,
// delivers a completion notification and starts the agent again. Until then
// the session is silent by design — for as long as the jobs take, which can
// exceed the model-idle budget — and counting that silence would abort a
// healthy run as a dead provider stream. So the client brackets the wait with
// beginBackgroundWork()/endBackgroundWork(), and while background work is
// pending this watchdog neither aborts nor accounts idle time. The pause ends
// the moment the agent is seen running again (session.execution.started), so a
// stalled resumed turn is still detected; the run's own AbortSignal is what
// bounds a job that never finishes.

// opencode event types that bracket tool execution, from the OpenCode 2.x
// V2Event union (https://opencode.ai/docs/api): `session.tool.called` when a
// tool call is dispatched, `session.tool.success` / `session.tool.failed` when
// it completes. `session.tool.input.*` deltas keep the idle clock fresh while
// the model *produces* the call (still model streaming) and are intentionally
// not counted — only `tool.called` starts a tool and only
// `tool.success` / `tool.failed` end it.
const TOOL_CALLED = "session.tool.called";
const TOOL_SUCCESS = "session.tool.success";
const TOOL_FAILED = "session.tool.failed";
// Emitted whenever an agent turn starts, including the one OpenCode starts by
// itself after a background job's completion notification.
const EXECUTION_STARTED = "session.execution.started";

// Default ratio of tool-stall timeout to model-idle threshold when a caller does
// not pass an explicit toolStallTimeoutMs. Keeps tests that shorten the model
// idle threshold proportional; production supplies a fixed 15m via the runner.
export const DEFAULT_TOOL_STALL_MULTIPLIER = 3;

// Default ratio of the cumulative model-idle budget to the model-idle threshold
// when a caller does not pass an explicit maxCumulativeModelIdleMs. Production
// default: 4 x 5m = 20m of total model-idle per run before the watchdog aborts
// the prompt attempt with ModelStreamStalledError.
export const DEFAULT_CUMULATIVE_IDLE_MULTIPLIER = 4;

/**
 * The reason placed on an attempt's AbortController when the watchdog aborts it
 * for a TOOL stall: a tool was dispatched (tool.called) and has stayed in-flight
 * with no session activity for `toolStallTimeoutMs`. This is a hung tool, not a
 * slow one — retrying the prompt is unsafe (the opencode server may still be
 * executing the tool) and pointless (the model would re-request it), so the
 * runner treats this abort as terminal and lets the run fail fast.
 */
export class ToolStreamStalledError extends UnexpectedStateError {
  public constructor(stallTimeoutMs: number) {
    super(
      `opencode tool stream appeared stalled: a tool was in-flight with no session activity for ${stallTimeoutMs}ms (tool.called without a matching tool.success/tool.failed)`,
    );
  }
}

/**
 * The reason placed on an attempt's AbortController when the watchdog aborts it
 * for a MODEL stall: cumulative model-idle time (waiting on the LLM, no tool in
 * flight) has exceeded the run's budget. Unlike a tool stall this is SAFE to
 * retry — no tool is executing, so re-sending the prompt cannot double-execute
 * anything — and unlike a single idle episode it means the provider stream is
 * dead rather than transiently unavailable (short episodes stay heartbeat-only
 * so opencode's own retry logic is never disturbed). The runner retries the
 * prompt a bounded number of times before letting this propagate as a terminal,
 * distinctly-named run failure.
 */
export class ModelStreamStalledError extends UnexpectedStateError {
  public constructor(
    maxCumulativeModelIdleMs: number,
    cumulativeModelIdleMs: number,
    episodeIdleMs: number,
  ) {
    super(
      `opencode model stream appeared stalled: cumulative model-idle ${cumulativeModelIdleMs}ms exceeded the ${maxCumulativeModelIdleMs}ms budget (current idle episode ${episodeIdleMs}ms, no tool in flight)`,
    );
  }
}

// Snapshot of the watchdog's observable state, emitted when a run is aborted so
// the timeout is self-diagnosing: pendingTools/idleMs/lastEventType distinguish
// a model-idle heartbeat, a hung tool, or an active loop at a glance;
// cumulativeModelIdleMs distinguishes a stalled run (large) from a busy one.
export interface StallWatchdogSnapshot {
  readonly armed: boolean;
  readonly pendingTools: number;
  readonly idleMs: number;
  readonly lastEventType: string | null;
  readonly modelIdleThresholdMs: number;
  readonly toolStallTimeoutMs: number;
  readonly cumulativeModelIdleMs: number;
  readonly maxCumulativeModelIdleMs: number;
  // True while an ask_question call is parked on a human. A large idleMs next
  // to it is an expected wait, not a hang.
  readonly awaitingInput: boolean;
  // True while the agent is idle with background work still pending (a
  // backgrounded command, running subagents). A large idleMs next to it is an
  // expected wait, not a stall.
  readonly backgroundWork: boolean;
}

// Minimal handle the watchdog needs to abort the in-flight prompt attempt. The
// runner passes its per-attempt controller (which also follows the run signal);
// the watchdog only ever aborts it, never reads its signal.
export interface StallAbortTarget {
  abort(reason?: unknown): void;
}

// The slice of the watchdog the ask_question wiring needs: bracket a human
// input wait so stall detection is suspended for exactly that period. Kept as
// an interface so the run-input decorator depends on the contract, not on the
// concrete watchdog.
export interface InputWaitAwareStallWatchdog {
  beginInputWait(): void;
  endInputWait(): void;
}

// The slice of the watchdog the OpenCode client needs: bracket the wait for
// background work so stall detection is suspended for exactly that period.
// Kept as an interface so the client depends on the contract, not on the
// concrete watchdog.
export interface BackgroundWorkAwareStallWatchdog {
  beginBackgroundWork(): void;
  endBackgroundWork(): void;
}

export interface StallWatchdogDeps {
  readonly clock?: () => number;
  readonly scheduler?: StallScheduler;
}

export interface StallScheduler {
  schedule(ms: number, fn: () => void): StallHandle;
}

export interface StallHandle {
  clear(): void;
}

export class TimeoutStallScheduler implements StallScheduler {
  public schedule(ms: number, fn: () => void): StallHandle {
    const handle = setTimeout(fn, ms);
    return { clear: () => clearTimeout(handle) };
  }
}

export class SessionStallWatchdog implements InputWaitAwareStallWatchdog, BackgroundWorkAwareStallWatchdog {
  private readonly clock: () => number;
  private readonly scheduler: StallScheduler;
  private readonly logger: Logger;
  private readonly modelIdleThresholdMs: number;
  private readonly toolStallTimeoutMs: number;
  private readonly maxCumulativeModelIdleMs: number;

  private lastActivityAt = 0;
  private pendingTools = 0;
  private lastEventType: string | null = null;
  private attempt: StallAbortTarget | null = null;
  private timer: StallHandle | null = null;
  private armed = false;

  // Cumulative model-idle accounting (persists across prompt attempts within a
  // run; reset only by disarm at run end). Only time spent in the model phase
  // (no tool in flight) with no session activity counts; idleEpisodeAccountedMs
  // tracks how much of the CURRENT idle episode has already been added, so each
  // fire accounts for exactly the newly-elapsed slice and a recovering episode
  // contributes nothing further.
  private cumulativeModelIdleMs = 0;
  private idleEpisodeAccountedMs = 0;

  // True between beginInputWait() and endInputWait(): the ask_question tool is
  // parked on a human and the session is silent by design. Owned exclusively by
  // that pair — deliberately NOT reset by beginAttempt, because a retried
  // prompt attempt can start while the previous attempt's question is still
  // pending server-side; only disarm (run end) clears it outright.
  private awaitingInput = false;

  // True between beginBackgroundWork() and endBackgroundWork(): the agent has
  // ended its turn with background jobs still running and the session is
  // silent until OpenCode notifies it of a completion. Cleared by the event
  // that shows the agent running again, by a new attempt (which re-sends the
  // prompt), and by disarm at run end.
  private backgroundWorkPending = false;

  public constructor(
    modelIdleThresholdMs: number,
    logger: Logger = noopLogger,
    deps: StallWatchdogDeps = {},
    // Upper bound on a single in-flight tool producing no activity. Defaults to
    // a multiple of the model-idle threshold so tests that shorten the threshold
    // get a proportionally shortened tool window; production passes an explicit
    // value.
    toolStallTimeoutMs: number = modelIdleThresholdMs * DEFAULT_TOOL_STALL_MULTIPLIER,
    // Total model-idle time allowed per run before the watchdog aborts the
    // prompt attempt with ModelStreamStalledError. Short idle episodes that
    // recover before the threshold never count (opencode's retry is left
    // undisturbed); only real dead air accumulates. Defaults to a multiple of
    // the threshold so tests that shorten the threshold get a proportionally
    // shortened budget.
    maxCumulativeModelIdleMs: number = modelIdleThresholdMs * DEFAULT_CUMULATIVE_IDLE_MULTIPLIER,
  ) {
    this.modelIdleThresholdMs = modelIdleThresholdMs;
    this.toolStallTimeoutMs = toolStallTimeoutMs;
    this.maxCumulativeModelIdleMs = maxCumulativeModelIdleMs;
    this.logger = logger;
    this.clock = deps.clock ?? Date.now;
    this.scheduler = deps.scheduler ?? new TimeoutStallScheduler();
  }

  // A run is only protected while armed. beginAttempt/endAttempt bracket each
  // prompt attempt so the watchdog never aborts a target that sendWithRetry
  // has already moved past.
  public arm(): void {
    this.armed = true;
    this.lastActivityAt = this.clock();
  }

  public disarm(): void {
    this.armed = false;
    this.clearTimer();
    this.attempt = null;
    this.pendingTools = 0;
    this.cumulativeModelIdleMs = 0;
    this.idleEpisodeAccountedMs = 0;
    this.awaitingInput = false;
    this.backgroundWorkPending = false;
  }

  public beginAttempt(target: StallAbortTarget): void {
    this.attempt = target;
    this.pendingTools = 0;
    this.lastActivityAt = this.clock();
    // A new attempt sends a prompt, so the agent is about to run: whatever
    // background work the previous attempt waited for, the client re-reports
    // it once this turn has ended.
    this.backgroundWorkPending = false;
    // A new attempt starts a fresh idle episode; the cumulative budget
    // intentionally persists across attempts within the run.
    this.idleEpisodeAccountedMs = 0;
    this.schedule();
  }

  public endAttempt(): void {
    this.attempt = null;
    this.clearTimer();
  }

  // Marks the start of a human input wait (the ask_question tool has been
  // invoked and now blocks on the operator). While the wait is in progress
  // onFire() neither aborts nor accounts idle time: a silent session is the
  // expected state, not a stall, and the run's own input-wait bound is what
  // ends an unanswered question. Inert while disarmed — there is nothing to
  // protect and no timer to keep alive.
  public beginInputWait(): void {
    if (!this.armed) {
      return;
    }
    this.awaitingInput = true;
  }

  // Marks the end of a human input wait (the form was answered, or the wait
  // was aborted). The idle clock restarts from now — mirroring
  // PausableRunTimeout.resume(), which restarts the execution clock with its
  // remaining budget — so the question's silence can never be charged against
  // the tool-stall window or the cumulative model-idle budget of whatever the
  // agent does next. Inert while disarmed.
  public endInputWait(): void {
    if (!this.armed) {
      return;
    }
    this.awaitingInput = false;
    this.lastActivityAt = this.clock();
    this.idleEpisodeAccountedMs = 0;
    if (this.attempt !== null) {
      this.schedule();
    }
  }

  // Marks the start of a background-work wait: the agent has ended its turn
  // while background jobs are still running and the session will stay silent
  // until OpenCode delivers a completion notification. Like an input wait, the
  // silence is the expected state, not a stall — neither abort nor idle
  // accounting applies, and the run's own AbortSignal bounds a job that never
  // finishes. Inert while disarmed.
  public beginBackgroundWork(): void {
    if (!this.armed) {
      return;
    }
    this.backgroundWorkPending = true;
  }

  // Marks the end of a background-work wait (the last job finished and its
  // notification turn ended, or the client is about to wait through a turn the
  // agent may be running). Restarts the idle clock from now, like
  // endInputWait(), so the wait's silence is never charged against what the
  // agent does next. Inert while disarmed.
  public endBackgroundWork(): void {
    if (!this.armed) {
      return;
    }
    this.backgroundWorkPending = false;
    this.lastActivityAt = this.clock();
    this.idleEpisodeAccountedMs = 0;
    if (this.attempt !== null) {
      this.schedule();
    }
  }

  public observe(event: OpencodeEvent): void {
    if (!this.armed) {
      return;
    }
    this.lastActivityAt = this.clock();
    this.lastEventType = event.type;
    this.idleEpisodeAccountedMs = 0;
    if (event.type === EXECUTION_STARTED) {
      // The agent is running again — most likely OpenCode started it because a
      // background job completed — so stall detection must be live for that
      // turn even before the client's next poll notices.
      this.backgroundWorkPending = false;
    }
    this.adjustToolBalance(event.type);
    // Reschedule so the deadline always tracks the most recent activity.
    if (this.attempt !== null) {
      this.schedule();
    }
  }

  private adjustToolBalance(type: string): void {
    if (type === TOOL_CALLED) {
      this.pendingTools = this.pendingTools + 1;
    } else if (type === TOOL_SUCCESS || type === TOOL_FAILED) {
      this.pendingTools = Math.max(0, this.pendingTools - 1);
    }
  }

  private schedule(): void {
    this.clearTimer();
    if (this.modelIdleThresholdMs <= 0 || this.attempt === null) {
      return;
    }
    this.timer = this.scheduler.schedule(this.modelIdleThresholdMs, () => this.onFire());
  }

  private onFire(): void {
    if (!this.armed || this.attempt === null) {
      return;
    }
    // The ask_question tool is parked on a human: the session is silent by
    // design, so neither the tool-stall window nor the model-idle budget may
    // run. Keep re-arming so detection resumes on endInputWait() and a debug
    // heartbeat keeps the parked run visible in the logs.
    if (this.awaitingInput) {
      this.logger.debug("opencode-runner", "run input wait in progress; stall detection paused", {
        idleMs: this.clock() - this.lastActivityAt,
        pendingTools: this.pendingTools,
        lastEventType: this.lastEventType,
      });
      this.schedule();
      return;
    }
    // Background jobs are running and the agent is waiting on them: the
    // session is silent by design until OpenCode notifies it of a completion.
    // Keep re-arming so detection resumes the moment the agent runs again
    // (endBackgroundWork, or the session.execution.started event) and a debug
    // heartbeat keeps the waiting run visible in the logs.
    if (this.backgroundWorkPending) {
      this.logger.debug("opencode-runner", "background work in progress; stall detection paused", {
        idleMs: this.clock() - this.lastActivityAt,
        pendingTools: this.pendingTools,
        lastEventType: this.lastEventType,
      });
      this.schedule();
      return;
    }
    const idleMs = this.clock() - this.lastActivityAt;
    if (this.pendingTools > 0) {
      // A tool is in-flight. The model-idle clock does not apply, but a tool
      // that has produced NO activity for toolStallTimeoutMs has hung (no
      // tool.success/tool.failed will ever arrive). Abort the attempt so the
      // runner can fail the run fast instead of waiting out the 1h run timeout.
      if (idleMs >= this.toolStallTimeoutMs) {
        const controller = this.attempt;
        this.attempt = null;
        this.logger.warn("opencode-runner", "tool stream stall detected, aborting prompt attempt", {
          toolStallTimeoutMs: this.toolStallTimeoutMs,
          idleMs,
          pendingTools: this.pendingTools,
          lastEventType: this.lastEventType,
        });
        controller.abort(new ToolStreamStalledError(this.toolStallTimeoutMs));
        return;
      }
      // Tool still running within the allowed window: defer to the run timeout
      // and re-arm for the next window. A debug heartbeat keeps a long-running
      // tool visible in the logs when debug verbosity is enabled.
      this.logger.debug("opencode-runner", "tool still in-flight, deferring stall abort", {
        idleMs,
        pendingTools: this.pendingTools,
        toolStallTimeoutMs: this.toolStallTimeoutMs,
        lastEventType: this.lastEventType,
      });
      this.schedule();
      return;
    }
    if (idleMs < this.modelIdleThresholdMs) {
      this.schedule();
      return;
    }
    // The model has been idle past the threshold while no tool is running.
    // Account the newly-elapsed slice of this idle episode against the run's
    // cumulative budget. Short episodes that recover before the threshold never
    // reach this point, so opencode's retry logic for transient unavailability
    // (rate limit, overload, dropped socket) is never disturbed.
    const newlyIdleMs = idleMs - this.idleEpisodeAccountedMs;
    if (newlyIdleMs > 0) {
      this.cumulativeModelIdleMs = this.cumulativeModelIdleMs + newlyIdleMs;
      this.idleEpisodeAccountedMs = idleMs;
    }
    if (this.cumulativeModelIdleMs >= this.maxCumulativeModelIdleMs) {
      // The provider stream is dead, not transiently unavailable: total dead
      // air has exhausted the run's budget. Abort the prompt attempt with a
      // distinct ModelStreamStalledError — safe to retry (no tool is in
      // flight); the runner retries a bounded number of times before failing.
      const controller = this.attempt;
      this.attempt = null;
      this.logger.warn("opencode-runner", "cumulative model-idle budget exceeded, aborting prompt attempt", {
        maxCumulativeModelIdleMs: this.maxCumulativeModelIdleMs,
        cumulativeModelIdleMs: this.cumulativeModelIdleMs,
        episodeIdleMs: idleMs,
        lastEventType: this.lastEventType,
      });
      controller.abort(
        new ModelStreamStalledError(this.maxCumulativeModelIdleMs, this.cumulativeModelIdleMs, idleMs),
      );
      return;
    }
    // Below the cumulative budget this is NOT an abort condition. opencode
    // itself retries/waits when the model is temporarily unavailable (rate
    // limit, overload, dropped socket), the same mechanism the opencode CLI
    // relies on to wait for quota to resume. Aborting and re-sending the prompt
    // would discard that in-flight retry and create a new prompt that hits the
    // same unavailable model. Emit a heartbeat so an operator can see the
    // session is quiet, then keep waiting — either the model recovers or the
    // cumulative budget above / the run's own AbortSignal (the 1h per-consumer
    // run timeout) bounds a permanently dead model.
    this.logger.warn("opencode-runner", "model idle past threshold; opencode is handling it, waiting", {
      modelIdleThresholdMs: this.modelIdleThresholdMs,
      idleMs,
      cumulativeModelIdleMs: this.cumulativeModelIdleMs,
      maxCumulativeModelIdleMs: this.maxCumulativeModelIdleMs,
      lastEventType: this.lastEventType,
    });
    this.schedule();
  }

  // Captures the observable state for diagnostic logging when a run is aborted
  // (timeout or manual). Must be called before disarm(), which clears state.
  public snapshot(): StallWatchdogSnapshot {
    return {
      armed: this.armed,
      pendingTools: this.pendingTools,
      idleMs: this.armed ? this.clock() - this.lastActivityAt : 0,
      lastEventType: this.lastEventType,
      modelIdleThresholdMs: this.modelIdleThresholdMs,
      toolStallTimeoutMs: this.toolStallTimeoutMs,
      cumulativeModelIdleMs: this.cumulativeModelIdleMs,
      maxCumulativeModelIdleMs: this.maxCumulativeModelIdleMs,
      awaitingInput: this.awaitingInput,
      backgroundWork: this.backgroundWorkPending,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.timer.clear();
      this.timer = null;
    }
  }
}

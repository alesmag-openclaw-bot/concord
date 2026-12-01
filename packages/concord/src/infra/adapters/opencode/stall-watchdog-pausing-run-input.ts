import type { AnswerMap, FormDefinition } from "../../../domain/entities/run-form";
import type { RequestRunInput } from "../../../domain/ports/in/request-run-input";
import type { InputWaitAwareStallWatchdog } from "./session-stall-watchdog";

/**
 * Decorates the run-input port the ask_question tool calls so the per-run stall
 * watchdog is paused for exactly the duration of the human wait.
 *
 * ask_question blocks until the operator submits the form — by design for up to
 * a full day — and opencode emits no session event while the call is pending.
 * Without this bracket the watchdog sees "a tool in flight with no activity" and
 * aborts the prompt attempt as a hung tool once toolStallTimeoutMs (15m) has
 * elapsed, killing a run that is merely waiting for its operator. The runner's
 * execution clock already pauses for the same wait (PausableRunTimeout); this
 * gives the stall watchdog the same pause/resume semantics:
 *
 * - beginInputWait() before delegating: the watchdog neither aborts nor accounts
 *   idle time;
 * - endInputWait() in a finally, whether the form was answered or the wait was
 *   aborted: detection resumes with a freshly restarted idle clock.
 *
 * An unanswered question is still bounded — by the run's input-wait timeout
 * (RunInputTimeoutAbortReason), not by the stall watchdog.
 */
export class StallWatchdogPausingRunInput implements RequestRunInput {
  public constructor(
    private readonly inner: RequestRunInput,
    private readonly watchdog: InputWaitAwareStallWatchdog,
  ) {}

  public async request(runId: string, definition: FormDefinition): Promise<AnswerMap> {
    this.watchdog.beginInputWait();
    try {
      return await this.inner.request(runId, definition);
    } finally {
      this.watchdog.endInputWait();
    }
  }
}

import type { Run } from "../../../domain/entities/run";
import type { RunDispatcher } from "../../../domain/interactors/run-dispatcher";
import { UnexpectedStateError } from "../../../domain/exceptions/errors";
import type { RunRepository } from "../../../domain/ports/out/run-repository";
import type { Clock } from "../../../domain/ports/out/clock";
import type { EventLifecycleObserver } from "../../../domain/ports/out/event-lifecycle-observer";
import type { Logger } from "../../../domain/ports/out/logger";
import type { PeakHours } from "../../../domain/peak-hours";
import type { Startable } from "../../main/startable";
import type { Closeable } from "../../main/closeable";
import { SYSTEM_TIMER, type SchedulerTimer } from "./off-peak-scheduler";

const SOURCE = "quota-wait-scheduler";
const LIST_PAGE_SIZE = 500;

// How long to wait before looking again at a run whose time came but could
// not be taken up: its consumer is disabled, or the repository refused the
// read. The run keeps the instant recorded on it; this is only when the
// scheduler next looks.
export const QUOTA_WAIT_RECHECK_MS = 60_000;

/**
 * Wakes the runs the engine parked in WAIT_FOR_QUOTA.
 *
 * The dispatcher parks a run when its model provider runs out of quota and
 * records on the run when to try again (QuotaWait.resumeAt). The scheduler
 * keeps one timer for the earliest of those instants among the parked runs
 * and, when it comes, re-drives every run whose instant has passed. It
 * learns of parks and of runs that stopped being parked through the
 * lifecycle observer, and reads the parked runs from the repository when it
 * starts — so a run parked before a restart is woken at the instant recorded
 * on it, or at once when that instant passed while the process was down.
 *
 * A parked run holds nothing in memory, which is why this is safe: what the
 * resumed execution needs is the run and its event, both persisted.
 */
export class QuotaWaitScheduler implements Startable, Closeable, EventLifecycleObserver {
  // The parked runs this scheduler knows of, each with the instant to wake
  // it. A run left parked because its consumer is disabled is kept here at
  // a time of reinspection instead.
  private readonly wakeups: Map<string, Date> = new Map();
  private timerHandle: unknown = null;
  private started = false;

  public constructor(
    private readonly dispatcher: RunDispatcher,
    private readonly runRepository: RunRepository,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly timer: SchedulerTimer = SYSTEM_TIMER,
  ) {}

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await this.reload();
    await this.drainDue();
    this.armNext();
  }

  public async close(): Promise<void> {
    this.started = false;
    this.cancelTimer();
    this.wakeups.clear();
  }

  public eventCreated(): void {}

  public runCreated(): void {}

  public runStateChanged(run: Run<unknown>): void {
    if (!this.started) {
      return;
    }
    if (run.state === "WAIT_FOR_QUOTA") {
      this.wakeups.set(run.id, wakeInstantOf(run, this.clock, this.logger));
    } else if (!this.wakeups.delete(run.id)) {
      // Not a run this scheduler is holding: nothing it keeps has changed.
      return;
    }
    this.armNext();
  }

  public pausedChanged(): void {}

  public peakHoursChanged(_peakHours: PeakHours | null): void {}

  public producerStateChanged(_producerId: string): void {}

  // Reads every run parked for quota. A run that went on between the
  // listing and now is dropped again when its time comes (resumeDetached
  // reports it no longer parked).
  private async reload(): Promise<void> {
    this.wakeups.clear();
    let covered = false;
    let offset = 0;
    while (!covered) {
      const page = await this.runRepository.listByState("WAIT_FOR_QUOTA", { limit: LIST_PAGE_SIZE, offset });
      for (const run of page.items) {
        this.wakeups.set(run.id, wakeInstantOf(run, this.clock, this.logger));
      }
      offset += page.items.length;
      covered = page.items.length === 0 || offset >= page.total;
    }
  }

  // Re-drives every run whose instant has passed. Each is taken out before
  // it is woken, so what its execution does next — park again, finish —
  // is all the scheduler needs to hear, through runStateChanged.
  private async drainDue(): Promise<void> {
    const nowMs = this.clock.now().getTime();
    for (const [runId, wakeAt] of [...this.wakeups]) {
      if (wakeAt.getTime() > nowMs) {
        continue;
      }
      this.wakeups.delete(runId);
      await this.wake(runId);
    }
  }

  private async wake(runId: string): Promise<void> {
    try {
      const outcome = await this.dispatcher.resumeDetached(runId);
      if (outcome.kind === "left-parked") {
        this.logger.info(SOURCE, "a quota-parked run stays parked: its consumer is disabled", { runId });
        this.wakeups.set(runId, new Date(this.clock.now().getTime() + QUOTA_WAIT_RECHECK_MS));
      } else if (outcome.kind === "failed") {
        this.logger.warn(SOURCE, "a quota-parked run was failed: its consumer is no longer registered", { runId });
      } else if (outcome.kind === "resumed") {
        // The execution is under way on the detached track; its own state
        // changes say what becomes of the run.
      } else if (outcome.kind === "not-parked") {
        // Ended or gone on by other means: nothing left to wake.
      } else {
        throw new UnexpectedStateError(`unknown resume outcome for run ${runId}`);
      }
    } catch (cause) {
      this.logger.error(SOURCE, "failed to resume a quota-parked run; looking again later", {
        runId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
      this.wakeups.set(runId, new Date(this.clock.now().getTime() + QUOTA_WAIT_RECHECK_MS));
    }
  }

  // One timer, for the earliest instant among the parked runs. A park with
  // an earlier instant re-arms it; one that is not does not.
  private armNext(): void {
    this.cancelTimer();
    if (!this.started) {
      return;
    }
    let earliestMs: number | null = null;
    for (const wakeAt of this.wakeups.values()) {
      if (earliestMs === null || wakeAt.getTime() < earliestMs) {
        earliestMs = wakeAt.getTime();
      }
    }
    if (earliestMs === null) {
      return;
    }
    const delayMs = Math.max(0, earliestMs - this.clock.now().getTime());
    this.timerHandle = this.timer.setTimeout(() => {
      void this.onFire();
    }, delayMs);
  }

  private async onFire(): Promise<void> {
    this.timerHandle = null;
    if (!this.started) {
      return;
    }
    await this.drainDue();
    this.armNext();
  }

  private cancelTimer(): void {
    if (this.timerHandle !== null) {
      this.timer.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }
}

// The instant to wake a parked run at: the one recorded on it. A run parked
// without one cannot occur — the dispatcher records it as it parks the run
// — and is looked at at once rather than left waiting for an instant that
// will never be set.
function wakeInstantOf(run: Run<unknown>, clock: Clock, logger: Logger): Date {
  if (run.quotaWait === null) {
    logger.error(SOURCE, "a quota-parked run records no resume instant; looking at it at once", { runId: run.id });
    return clock.now();
  }
  return run.quotaWait.resumeAt;
}

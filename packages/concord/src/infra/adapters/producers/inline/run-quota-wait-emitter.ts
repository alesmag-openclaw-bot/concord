import type { Run } from "../../../../domain/entities/run";
import type { Event } from "../../../../domain/entities/event";
import type { PeakHours } from "../../../../domain/peak-hours";
import {
  RUN_QUOTA_WAIT,
  type RunQuotaWaitEventEmitter,
  type RunQuotaWaitPayload,
} from "../../../../domain/events/run-quota-wait-event";
import type { EventLifecycleObserver } from "../../../../domain/ports/out/event-lifecycle-observer";
import type { Logger } from "../../../../domain/ports/out/logger";

const SOURCE = "run-quota-wait-emitter";

/**
 * Announces, as a `run.quota_wait` event, every run that parks for its model
 * provider's exhausted quota — so that whatever a deployment keeps watching
 * (a chat, a log) learns the chain has paused and when it will go on, where
 * before the same refusal failed the run and was noticed as a failure.
 *
 * The first park of a run is always announced. A later one is announced only
 * when the provider named a new instant for its quota: that the quota was
 * still exhausted when it was expected back is news. A run retried on a
 * period, because its provider says nothing about when the quota returns, is
 * not announced again at every retry.
 */
export class RunQuotaWaitEmitter implements EventLifecycleObserver {
  public constructor(
    private readonly producer: RunQuotaWaitEventEmitter,
    private readonly logger: Logger,
  ) {}

  public eventCreated(_event: Event<unknown>): void {}

  public runCreated(_run: Run<unknown>): void {}

  public runStateChanged(run: Run<unknown>): void {
    if (run.state !== "WAIT_FOR_QUOTA") {
      return;
    }
    const quotaWait = run.quotaWait;
    if (quotaWait === null) {
      this.logger.error(SOURCE, "a quota-parked run records no wait; not announcing it", { runId: run.id });
      return;
    }
    if (quotaWait.attempts !== 1 && quotaWait.resetAt === null) {
      return;
    }
    const payload: RunQuotaWaitPayload = {
      runId: run.id,
      consumerId: run.consumerId,
      resumeAt: quotaWait.resumeAt.toISOString(),
      resetAt: quotaWait.resetAt === null ? null : quotaWait.resetAt.toISOString(),
      since: quotaWait.since.toISOString(),
      attempts: quotaWait.attempts,
      providerId: quotaWait.providerId,
      message: quotaWait.message,
    };
    // Detached on purpose, and never allowed to fail the park it announces:
    // the run is already parked and persisted, and a notifier that cannot be
    // reached is no reason to undo that.
    void this.producer.emit(`${run.id}/quota-wait/${quotaWait.attempts}`, RUN_QUOTA_WAIT, payload).catch((cause: unknown) => {
      this.logger.error(SOURCE, "failed to announce a run parking for provider quota", {
        runId: run.id,
        consumerId: run.consumerId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    });
  }

  public pausedChanged(_paused: boolean): void {}

  public peakHoursChanged(_peakHours: PeakHours | null): void {}

  public producerStateChanged(_producerId: string): void {}
}

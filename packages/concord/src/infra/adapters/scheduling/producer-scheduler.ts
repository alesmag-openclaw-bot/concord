import type { Producer } from "../../../domain/ports/in/producer";
import type { EventSink } from "../../../domain/ports/in/event-sink";
import type { ProducerStateRepository } from "../../../domain/ports/out/producer-state-repository";
import type { PauseStateRepository } from "../../../domain/ports/out/pause-state-repository";
import type { PeakHoursRepository } from "../../../domain/ports/out/peak-hours-repository";
import type { PeakSchedule } from "../../../domain/ports/out/peak-schedule";
import type { Clock } from "../../../domain/ports/out/clock";
import type { Logger } from "../../../domain/ports/out/logger";
import type { EventLifecycleObserver } from "../../../domain/ports/out/event-lifecycle-observer";
import type { Event } from "../../../domain/entities/event";
import type { Run } from "../../../domain/entities/run";
import type { PeakHours } from "../../../domain/peak-hours";
import type { Startable } from "../../main/startable";
import type { Closeable } from "../../main/closeable";
import { SYSTEM_TIMER, type SchedulerTimer } from "./off-peak-scheduler";

const SOURCE = "producer-scheduler";

/** What made the scheduler look at a producer again. */
type Trigger = "boot" | "peak-hours-changed" | "paused-changed" | "producer-state-changed" | "boundary";

/** What the rule asks of a producer, and the condition that decided it. */
interface Engagement {
  readonly engage: boolean;
  readonly reason: string;
}

/**
 * The single owner of producer start and stop.
 *
 * A producer that is not flagged off-peak-only is engaged from boot to
 * shutdown, exactly as producers always were. A flagged one is engaged
 * exactly while three conditions hold together — it is enabled, the app is
 * not paused and the current instant is off-peak — and is stopped otherwise,
 * so it emits nothing, muted or otherwise, until all three hold again.
 *
 * The rule is read from the producer's own enabled flag and from the pause
 * state rather than from a copy of them, and it is re-evaluated only when
 * peak hours change, the pause state changes, a producer's flag is
 * persisted, or a peak boundary passes: the engine keeps no periodic
 * wake-up of its own. Evaluations are serialized, so a trigger that arrives
 * while another is running is queued, never run concurrently.
 */
export class ProducerScheduler implements Startable, Closeable, EventLifecycleObserver {
  private readonly producers: Producer[] = [];
  // The producers this scheduler has started and not stopped: being in this
  // set is what "engaged" means. A rejected start or stop changes nothing
  // here, so the next evaluation retries the transition the rule asked for.
  private readonly engaged: Set<Producer> = new Set();
  private tail: Promise<void> = Promise.resolve();
  private sink: EventSink | null = null;
  private started = false;
  private timerHandle: unknown = null;

  public constructor(
    private readonly producerStateRepository: ProducerStateRepository,
    private readonly pauseStateRepository: PauseStateRepository,
    private readonly peakHoursRepository: PeakHoursRepository,
    private readonly peakSchedule: PeakSchedule,
    private readonly clock: Clock,
    private readonly logger: Logger,
    private readonly timer: SchedulerTimer = SYSTEM_TIMER,
  ) {}

  public add(producer: Producer): void {
    this.producers.push(producer);
  }

  /**
   * The boot step, in the place where the app started the producers itself:
   * every producer whose flag is not set is started, in registration order,
   * and the flagged ones are left stopped until the rule engages them.
   */
  public async startProducers(sink: EventSink): Promise<void> {
    this.sink = sink;
    const flags = await Promise.allSettled(
      this.producers.map((producer) => this.producerStateRepository.getOffPeakOnly(producer.producerId)),
    );
    const starts: Promise<void>[] = [];
    this.producers.forEach((producer, index) => {
      const flag = flags[index];
      if (flag.status === "rejected") {
        // Treated as not set, so a storage fault never changes which
        // producers run at boot.
        this.logger.error(SOURCE, "producer flag could not be read; treating it as not set", {
          producerId: producer.producerId,
          error: describeCause(flag.reason),
        });
        starts.push(this.engage(producer, "boot", "flag unreadable, treated as not set"));
        return;
      }
      if (flag.value) {
        return;
      }
      starts.push(this.engage(producer, "boot", "always-on"));
    });
    await Promise.allSettled(starts);
  }

  /** The last step of boot: every flagged producer is evaluated against the
   * rule and the boundary timer is armed. */
  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    await this.fire(() => this.run("boot", null));
  }

  /** Cancels the timer and stops every engaged producer, exactly once. */
  public async close(): Promise<void> {
    this.started = false;
    this.cancelTimer();
    // Behind the evaluations already queued, so none can start a producer
    // after this step has stopped it.
    await this.fire(async () => {
      const stops = [...this.engaged].map((producer) => this.stop(producer));
      await Promise.allSettled(stops);
    });
  }

  public eventCreated(_event: Event<unknown>): void {}

  public runCreated(_run: Run<unknown>): void {}

  public runStateChanged(_run: Run<unknown>): void {}

  public pausedChanged(): void {
    if (!this.started) {
      return;
    }
    this.fire(() => this.run("paused-changed", null));
  }

  public peakHoursChanged(_peakHours: PeakHours | null): void {
    if (!this.started) {
      return;
    }
    this.fire(() => this.run("peak-hours-changed", null));
  }

  public producerStateChanged(producerId: string): void {
    if (!this.started) {
      return;
    }
    const producer = this.producers.find((candidate) => candidate.producerId === producerId);
    if (producer === undefined) {
      return;
    }
    this.fire(() => this.run("producer-state-changed", producer));
  }

  /** Evaluates every flagged producer — or the one named — against the rule,
   * then re-arms the boundary timer. */
  private async run(trigger: Trigger, only: Producer | null): Promise<void> {
    for (const producer of this.producers) {
      const named = producer === only;
      if (only !== null && !named) {
        continue;
      }
      await this.evaluate(producer, trigger, named);
    }
    await this.armBoundary();
  }

  // `named` is true for the one producer a producerStateChanged names, which
  // is evaluated whether flagged or not; every other evaluation covers the
  // flagged producers alone.
  private async evaluate(producer: Producer, trigger: Trigger, named: boolean): Promise<void> {
    let flagged: boolean;
    try {
      flagged = await this.producerStateRepository.getOffPeakOnly(producer.producerId);
    } catch (cause) {
      // Nothing is known about the flag, so the producer is left exactly as
      // it is: a storage fault must never change which producers run.
      this.logger.error(SOURCE, "producer flag could not be read; leaving the producer as it is", {
        producerId: producer.producerId,
        trigger,
        error: describeCause(cause),
      });
      return;
    }
    if (!flagged && !named) {
      return;
    }
    let engagement: Engagement;
    try {
      engagement = await this.engagementFor(producer, flagged);
    } catch (cause) {
      this.logger.error(SOURCE, "producer could not be evaluated; leaving it as it is", {
        producerId: producer.producerId,
        trigger,
        error: describeCause(cause),
      });
      return;
    }
    if (engagement.engage) {
      await this.engage(producer, trigger, engagement.reason);
    } else {
      await this.disengage(producer, trigger, engagement.reason);
    }
  }

  private async engagementFor(producer: Producer, flagged: boolean): Promise<Engagement> {
    if (!flagged) {
      return { engage: true, reason: "always-on" };
    }
    const enabled = await this.producerStateRepository.get(producer.producerId);
    if (!enabled) {
      return { engage: false, reason: "producer disabled" };
    }
    const paused = await this.pauseStateRepository.isPaused();
    if (paused) {
      return { engage: false, reason: "app paused" };
    }
    const peakHours = await this.peakHoursRepository.get();
    if (this.peakSchedule.isPeakAt(peakHours, this.clock.now())) {
      return { engage: false, reason: "peak" };
    }
    return { engage: true, reason: "enabled, not paused, off-peak" };
  }

  private async engage(producer: Producer, trigger: Trigger, reason: string): Promise<void> {
    if (this.engaged.has(producer)) {
      return;
    }
    const sink = this.sink;
    if (sink === null) {
      this.logger.error(SOURCE, "producer could not be started: no event sink", {
        producerId: producer.producerId,
        trigger,
        reason,
      });
      return;
    }
    try {
      await producer.start(sink);
    } catch (cause) {
      // Left as it is — not engaged — so the next evaluation retries it.
      this.logger.error(SOURCE, "producer failed to start", {
        producerId: producer.producerId,
        trigger,
        reason,
        error: describeCause(cause),
      });
      return;
    }
    this.engaged.add(producer);
    this.logger.info(SOURCE, "producer engaged", {
      producerId: producer.producerId,
      trigger,
      reason,
    });
  }

  private async disengage(producer: Producer, trigger: Trigger, reason: string): Promise<void> {
    if (!this.engaged.has(producer)) {
      return;
    }
    try {
      await producer.stop();
    } catch (cause) {
      // Left engaged, so the next evaluation — and close — retries the stop.
      this.logger.error(SOURCE, "producer failed to stop", {
        producerId: producer.producerId,
        trigger,
        reason,
        error: describeCause(cause),
      });
      return;
    }
    this.engaged.delete(producer);
    this.logger.info(SOURCE, "producer disengaged", {
      producerId: producer.producerId,
      trigger,
      reason,
    });
  }

  private async stop(producer: Producer): Promise<void> {
    // Removed first, so a producer is never stopped twice.
    this.engaged.delete(producer);
    try {
      await producer.stop();
    } catch (cause) {
      this.logger.error(SOURCE, "producer failed to stop", {
        producerId: producer.producerId,
        trigger: "shutdown",
        error: describeCause(cause),
      });
    }
  }

  /** Arms the timer for the earlier of the two peak boundaries, and only
   * while a producer is flagged and the window is effective. */
  private async armBoundary(): Promise<void> {
    this.cancelTimer();
    const flagged = await this.anyFlagged();
    if (!flagged) {
      return;
    }
    const peakHours = await this.peakHoursRepository.get();
    const now = this.clock.now();
    const peak = this.peakSchedule.nextPeakBoundary(peakHours, now);
    const offPeak = this.peakSchedule.nextOffPeakBoundary(peakHours, now);
    if (peak === null || offPeak === null) {
      return;
    }
    const next = peak.getTime() <= offPeak.getTime() ? peak : offPeak;
    const delay = Math.max(0, next.getTime() - now.getTime());
    this.timerHandle = this.timer.setTimeout(() => {
      void this.onBoundary();
    }, delay);
  }

  private async onBoundary(): Promise<void> {
    this.timerHandle = null;
    if (!this.started) {
      return;
    }
    await this.fire(() => this.run("boundary", null));
  }

  private async anyFlagged(): Promise<boolean> {
    const flags = await Promise.allSettled(
      this.producers.map((producer) => this.producerStateRepository.getOffPeakOnly(producer.producerId)),
    );
    let flagged = false;
    flags.forEach((flag, index) => {
      if (flag.status === "rejected") {
        this.logger.error(SOURCE, "producer flag could not be read; treating it as not set", {
          producerId: this.producers[index].producerId,
          error: describeCause(flag.reason),
        });
      } else if (flag.value) {
        flagged = true;
      }
    });
    return flagged;
  }

  // Evaluations are serialized: each waits for the one before it, whichever
  // way that one ended. A failing task is logged here and never escapes, so
  // the chain — and the process — survive it.
  private async fire(task: () => Promise<void>): Promise<void> {
    const run = this.tail.then(task, task);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    try {
      await run;
    } catch (cause) {
      this.logger.error(SOURCE, "producer evaluation failed", { error: describeCause(cause) });
    }
  }

  private cancelTimer(): void {
    if (this.timerHandle !== null) {
      this.timer.clearTimeout(this.timerHandle);
      this.timerHandle = null;
    }
  }
}

function describeCause(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

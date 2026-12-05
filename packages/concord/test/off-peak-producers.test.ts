import { describe, it, expect } from "vitest";

import type { EventSink } from "../src/domain/ports/in/event-sink";
import type { Producer } from "../src/domain/ports/in/producer";
import type { Registration } from "../src/domain/ports/in/registration";
import type { PeakHours } from "../src/domain/peak-hours";
import type { PeakSchedule } from "../src/domain/ports/out/peak-schedule";
import type { Clock } from "../src/domain/ports/out/clock";
import type { LogEntry, Logger, LogLevel } from "../src/domain/ports/out/logger";
import type { SchedulerTimer } from "../src/infra/adapters/scheduling/off-peak-scheduler";
import { ProducerScheduler } from "../src/infra/adapters/scheduling/producer-scheduler";
import { IntlPeakSchedule } from "../src/infra/adapters/scheduling/intl-peak-schedule";
import { InMemoryProducerStateRepository } from "../src/infra/adapters/stores/in-memory-producer-state-repository";
import { InMemoryPauseStateRepository } from "../src/infra/adapters/stores/in-memory-pause-state-repository";
import { InMemoryPeakHoursRepository } from "../src/infra/adapters/stores/in-memory-peak-hours-repository";
import { RecordingEventSink, FixedClock } from "./helpers";

const NOW = new Date("2026-07-05T08:00:00Z");
const WINDOW: PeakHours = { start: "09:00", end: "17:00", timezone: "UTC" };

/** A producer that records every start and stop the scheduler makes. */
class RecordingProducer implements Producer {
  public readonly producerId: string;
  public starts = 0;
  public stops = 0;
  public readonly sinks: EventSink[] = [];
  public startError: Error | null = null;
  public stopError: Error | null = null;
  /** When set, `start` waits for it, so a test can hold an evaluation open. */
  public startGate: Promise<void> | null = null;

  public constructor(producerId: string) {
    this.producerId = producerId;
  }

  public register(_registration: Registration): void {}

  public async start(sink: EventSink): Promise<void> {
    this.starts += 1;
    if (this.startError !== null) {
      throw this.startError;
    }
    if (this.startGate !== null) {
      await this.startGate;
    }
    this.sinks.push(sink);
  }

  public async stop(): Promise<void> {
    this.stops += 1;
    if (this.stopError !== null) {
      throw this.stopError;
    }
  }
}

/** The peak schedule as a dial the test turns. */
class ControllablePeakSchedule implements PeakSchedule {
  public constructor(private readonly peak: boolean) {}

  public isPeakAt(peakHours: PeakHours | null): boolean {
    if (peakHours === null) {
      return false;
    }
    return this.peak;
  }

  public nextOffPeakBoundary(): Date | null {
    return null;
  }

  public nextPeakBoundary(): Date | null {
    return null;
  }
}

/** A clock the test advances by hand. */
class SteppingClock implements Clock {
  public current: Date;

  public constructor(start: Date) {
    this.current = start;
  }

  public now(): Date {
    return this.current;
  }
}

/** Captures every timer the scheduler arms and lets the test fire them. */
class ManualTimer implements SchedulerTimer {
  public readonly armed: Array<{ readonly ms: number; readonly callback: () => void }> = [];
  public readonly cleared: unknown[] = [];

  public setTimeout(callback: () => void, ms: number): unknown {
    this.armed.push({ ms, callback });
    return this.armed.length;
  }

  public clearTimeout(handle: unknown): void {
    this.cleared.push(handle);
  }

  public fire(): void {
    const last = this.armed[this.armed.length - 1];
    if (last === undefined) {
      throw new Error("no timer is armed");
    }
    last.callback();
  }
}

class RecordingLogger implements Logger {
  public readonly entries: LogEntry[] = [];

  public log(entry: LogEntry): void {
    this.entries.push(entry);
  }

  public debug(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ timestamp: NOW.toISOString(), level: "debug", source, message, fields });
  }

  public info(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ timestamp: NOW.toISOString(), level: "info", source, message, fields });
  }

  public warn(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ timestamp: NOW.toISOString(), level: "warn", source, message, fields });
  }

  public error(source: string, message: string, fields?: Readonly<Record<string, unknown>>): void {
    this.entries.push({ timestamp: NOW.toISOString(), level: "error", source, message, fields });
  }

  public ofLevel(level: LogLevel): LogEntry[] {
    return this.entries.filter((entry) => entry.level === level);
  }
}

/** A producer state repository whose flag reads can be made to fail. */
class UnreliableProducerStateRepository extends InMemoryProducerStateRepository {
  public flagReadsFail = false;

  public async getOffPeakOnly(producerId: string): Promise<boolean> {
    if (this.flagReadsFail) {
      throw new Error("producer state storage is unavailable");
    }
    return super.getOffPeakOnly(producerId);
  }
}

interface FixtureOptions {
  readonly peakHours: PeakHours | null;
  readonly schedule: PeakSchedule;
  readonly clock: Clock;
}

interface Fixture {
  readonly scheduler: ProducerScheduler;
  readonly producerStates: UnreliableProducerStateRepository;
  readonly pauseState: InMemoryPauseStateRepository;
  readonly peakHours: InMemoryPeakHoursRepository;
  readonly logger: RecordingLogger;
  readonly timer: ManualTimer;
}

function buildFixture(options: FixtureOptions): Fixture {
  const producerStates = new UnreliableProducerStateRepository();
  const pauseState = new InMemoryPauseStateRepository();
  const peakHours = new InMemoryPeakHoursRepository();
  void peakHours.set(options.peakHours);
  const logger = new RecordingLogger();
  const timer = new ManualTimer();
  const scheduler = new ProducerScheduler(
    producerStates,
    pauseState,
    peakHours,
    options.schedule,
    options.clock,
    logger,
    timer,
  );
  return { scheduler, producerStates, pauseState, peakHours, logger, timer };
}

/** Lets the queued evaluations — microtasks only — run to the end. */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

const sink = new RecordingEventSink();

/** Boots the scheduler on one producer, flagged or not, and runs `start`. */
async function bootOne(
  fixture: Fixture,
  producer: RecordingProducer,
  flagged: boolean,
): Promise<void> {
  fixture.scheduler.add(producer);
  await fixture.producerStates.setOffPeakOnly(producer.producerId, flagged);
  await fixture.scheduler.startProducers(sink);
  await fixture.scheduler.start();
}

describe("ProducerScheduler.boot", () => {
  it("starts an unflagged producer in startProducers and does not stop it before close", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("always-on");

    await bootOne(fixture, producer, false);

    expect(producer.starts).toBe(1);
    expect(producer.stops).toBe(0);
    expect(producer.sinks[0]).toBe(sink);
    await fixture.scheduler.close();
    expect(producer.stops).toBe(1);
  });

  it("leaves a flagged producer stopped in startProducers, even off-peak", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("flagged");

    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("flagged", true);
    await fixture.scheduler.startProducers(sink);

    expect(producer.starts).toBe(0);
    await fixture.scheduler.close();
    expect(producer.stops).toBe(0);
  });

  it("starts producers in registration order", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const order: string[] = [];
    const first = new RecordingProducer("first");
    const second = new RecordingProducer("second");
    const third = new RecordingProducer("third");
    const record = (producer: RecordingProducer): void => {
      const original = producer.start.bind(producer);
      producer.start = async (given: EventSink): Promise<void> => {
        order.push(producer.producerId);
        await original(given);
      };
    };
    record(first);
    record(second);
    record(third);
    fixture.scheduler.add(first);
    fixture.scheduler.add(second);
    fixture.scheduler.add(third);
    await fixture.producerStates.setOffPeakOnly("second", true);

    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();

    expect(order).toEqual(["first", "third", "second"]);
    await fixture.scheduler.close();
  });

  it("treats a flag that cannot be read at boot as not set, and logs it", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("unreadable");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("unreadable", true);
    fixture.producerStates.flagReadsFail = true;

    await fixture.scheduler.startProducers(sink);

    expect(producer.starts).toBe(1);
    const errors = fixture.logger.ofLevel("error");
    expect(errors.some((entry) => entry.source === "producer-scheduler" && entry.message === "producer flag could not be read; treating it as not set")).toBe(true);
    await fixture.scheduler.close();
  });

  it("leaves a producer exactly as it is when its flag cannot be read after boot", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("stopped-in-peak");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("stopped-in-peak", true);
    await fixture.scheduler.startProducers(sink);

    fixture.producerStates.flagReadsFail = true;
    await fixture.scheduler.start();
    fixture.scheduler.producerStateChanged("stopped-in-peak");
    await flush();

    expect(producer.starts).toBe(0);
    expect(fixture.logger.ofLevel("error").some((entry) => entry.message === "producer flag could not be read; leaving the producer as it is")).toBe(true);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler rule: a flagged producer is engaged exactly while enabled, unpaused and off-peak", () => {
  const combinations: ReadonlyArray<{ readonly enabled: boolean; readonly paused: boolean; readonly peak: boolean }> = [
    { enabled: true, paused: true, peak: true },
    { enabled: true, paused: true, peak: false },
    { enabled: true, paused: false, peak: true },
    { enabled: true, paused: false, peak: false },
    { enabled: false, paused: true, peak: true },
    { enabled: false, paused: true, peak: false },
    { enabled: false, paused: false, peak: true },
    { enabled: false, paused: false, peak: false },
  ];

  for (const combination of combinations) {
    const name = `enabled=${combination.enabled}, paused=${combination.paused}, peak=${combination.peak}`;
    it(name, async () => {
      const fixture = buildFixture({ peakHours: WINDOW, schedule: new ControllablePeakSchedule(combination.peak), clock: new FixedClock(NOW) });
      const producer = new RecordingProducer("p");
      fixture.scheduler.add(producer);
      await fixture.producerStates.setOffPeakOnly("p", true);
      await fixture.producerStates.setEnabled("p", combination.enabled);
      await fixture.pauseState.setPaused(combination.paused);
      await fixture.scheduler.startProducers(sink);

      await fixture.scheduler.start();

      const allHold = combination.enabled && !combination.paused && !combination.peak;
      expect(producer.starts).toBe(allHold ? 1 : 0);
      await fixture.scheduler.close();
      expect(producer.stops).toBe(allHold ? 1 : 0);
    });
  }

  it("engages whenever enabled and unpaused once the window is cleared", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");

    await bootOne(fixture, producer, true);

    expect(producer.starts).toBe(1);
    expect(fixture.logger.ofLevel("info").some((entry) => entry.message === "producer engaged" && entry.fields?.reason === "enabled, not paused, off-peak")).toBe(true);
    await fixture.scheduler.close();
  });

  it("logs every transition at info level with the producer id and the condition", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);

    await fixture.pauseState.setPaused(true);
    fixture.scheduler.pausedChanged();
    await flush();

    const transitions = fixture.logger.ofLevel("info").filter((entry) => entry.fields?.producerId === "p");
    expect(transitions.map((entry) => [entry.message, entry.fields?.trigger, entry.fields?.reason])).toEqual([
      ["producer engaged", "boot", "enabled, not paused, off-peak"],
      ["producer disengaged", "paused-changed", "app paused"],
    ]);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler boundary timer", () => {
  function buildAroundBoundaries(): { readonly fixture: Fixture; readonly clock: SteppingClock; readonly producer: RecordingProducer } {
    const clock = new SteppingClock(new Date("2026-07-05T08:00:00Z"));
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new IntlPeakSchedule(), clock });
    const producer = new RecordingProducer("p");
    return { fixture, clock, producer };
  }

  it("disengages when peak begins and engages again when it ends", async () => {
    const { fixture, clock, producer } = buildAroundBoundaries();
    await bootOne(fixture, producer, true);

    // 08:00Z, off-peak: engaged, and armed for today's start at 09:00Z.
    expect(producer.starts).toBe(1);
    expect(fixture.timer.armed).toHaveLength(1);
    expect(fixture.timer.armed[0].ms).toBe(60 * 60 * 1000);

    clock.current = new Date("2026-07-05T09:00:00Z");
    fixture.timer.fire();
    await flush();

    // Peak: disengaged, and armed for today's end at 17:00Z.
    expect(producer.stops).toBe(1);
    expect(fixture.timer.armed).toHaveLength(2);
    expect(fixture.timer.armed[1].ms).toBe(8 * 60 * 60 * 1000);

    clock.current = new Date("2026-07-05T17:00:00Z");
    fixture.timer.fire();
    await flush();

    // Off-peak again: engaged, and armed for tomorrow's start.
    expect(producer.starts).toBe(2);
    expect(fixture.timer.armed).toHaveLength(3);
    expect(fixture.timer.armed[2].ms).toBe(16 * 60 * 60 * 1000);

    await fixture.scheduler.close();
    // A timer that has already fired leaves no handle; only the one still
    // armed when the scheduler closes is cleared.
    expect(fixture.timer.cleared).toEqual([3]);
  });

  it("arms for the earlier boundary from inside an overnight window after midnight", async () => {
    const overnight: PeakHours = { start: "22:00", end: "06:00", timezone: "UTC" };
    const clock = new SteppingClock(new Date("2026-07-06T03:00:00Z"));
    const fixture = buildFixture({ peakHours: overnight, schedule: new IntlPeakSchedule(), clock });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);

    // 03:00Z is inside the window: the next boundary is its end at 06:00Z,
    // not the next start at 22:00Z.
    expect(producer.starts).toBe(0);
    expect(fixture.timer.armed).toHaveLength(1);
    expect(fixture.timer.armed[0].ms).toBe(3 * 60 * 60 * 1000);

    await fixture.scheduler.close();
  });

  it("is not armed when nothing is flagged", async () => {
    const clock = new SteppingClock(new Date("2026-07-05T08:00:00Z"));
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new IntlPeakSchedule(), clock });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, false);

    expect(producer.starts).toBe(1);
    expect(fixture.timer.armed).toHaveLength(0);
    await fixture.scheduler.close();
  });

  it("is not armed when the window is degenerate", async () => {
    const clock = new SteppingClock(new Date("2026-07-05T08:00:00Z"));
    const fixture = buildFixture({ peakHours: { start: "09:00", end: "09:00", timezone: "UTC" }, schedule: new IntlPeakSchedule(), clock });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);

    // A degenerate window is off-peak all day: engaged, with nothing to wait for.
    expect(producer.starts).toBe(1);
    expect(fixture.timer.armed).toHaveLength(0);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler.peakHoursChanged", () => {
  it("re-evaluates every flagged producer and re-arms the timer", async () => {
    const clock = new SteppingClock(new Date("2026-07-05T08:00:00Z"));
    const schedule = new IntlPeakSchedule();
    const fixture = buildFixture({ peakHours: { start: "07:00", end: "23:00", timezone: "UTC" }, schedule, clock });
    const flagged = new RecordingProducer("flagged");
    const alwaysOn = new RecordingProducer("always-on");
    fixture.scheduler.add(flagged);
    fixture.scheduler.add(alwaysOn);
    await fixture.producerStates.setOffPeakOnly("flagged", true);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();

    // 08:00Z inside 07:00–23:00: the flagged producer is left stopped.
    expect(flagged.starts).toBe(0);
    expect(alwaysOn.starts).toBe(1);
    expect(fixture.timer.armed).toHaveLength(1);
    expect(fixture.timer.armed[0].ms).toBe(15 * 60 * 60 * 1000);

    await fixture.peakHours.set(WINDOW);
    fixture.scheduler.peakHoursChanged(WINDOW);
    await flush();

    // 08:00Z is outside 09:00–17:00: engaged, and armed for the new start.
    expect(flagged.starts).toBe(1);
    expect(alwaysOn.stops).toBe(0);
    expect(fixture.timer.armed).toHaveLength(2);
    expect(fixture.timer.armed[1].ms).toBe(60 * 60 * 1000);
    await fixture.scheduler.close();
  });

  it("engages a flagged producer when the window is cleared", async () => {
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);
    expect(producer.starts).toBe(0);

    await fixture.peakHours.set(null);
    fixture.scheduler.peakHoursChanged(null);
    await flush();

    expect(producer.starts).toBe(1);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler.pausedChanged", () => {
  it("disengages every flagged producer when the app is paused and engages them again when it is not", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const flagged = new RecordingProducer("flagged");
    const alwaysOn = new RecordingProducer("always-on");
    fixture.scheduler.add(flagged);
    fixture.scheduler.add(alwaysOn);
    await fixture.producerStates.setOffPeakOnly("flagged", true);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();
    expect(flagged.starts).toBe(1);

    await fixture.pauseState.setPaused(true);
    fixture.scheduler.pausedChanged();
    await flush();

    // An unflagged producer keeps polling while the app is paused, as today.
    expect(flagged.stops).toBe(1);
    expect(alwaysOn.stops).toBe(0);

    await fixture.pauseState.setPaused(false);
    fixture.scheduler.pausedChanged();
    await flush();

    expect(flagged.starts).toBe(2);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler.producerStateChanged", () => {
  async function bootFlagged(fixture: Fixture, producer: RecordingProducer): Promise<void> {
    await bootOne(fixture, producer, true);
  }

  it("engages a stopped flagged producer when it is enabled", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("p", true);
    await fixture.producerStates.setEnabled("p", false);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();
    expect(producer.starts).toBe(0);

    await fixture.producerStates.setEnabled("p", true);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    expect(producer.starts).toBe(1);
    await fixture.scheduler.close();
  });

  it("engages when the flag is set again, reading the enabled flag as it is now", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("p", true);
    await fixture.producerStates.setEnabled("p", false);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();
    expect(producer.starts).toBe(0);

    // Enabled out from under the scheduler, as the local-mode CLI does: the
    // next notification about this producer reads the flags as they are.
    await fixture.producerStates.setEnabled("p", true);
    await fixture.producerStates.setOffPeakOnly("p", true);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    expect(producer.starts).toBe(1);
    await fixture.scheduler.close();
  });

  it("disengages an engaged flagged producer when it is disabled", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootFlagged(fixture, producer);
    expect(producer.starts).toBe(1);

    await fixture.producerStates.setEnabled("p", false);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    expect(producer.stops).toBe(1);
    await fixture.scheduler.close();
  });

  it("disengages a producer that is flagged while it is peak", async () => {
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, false);
    expect(producer.starts).toBe(1);

    await fixture.producerStates.setOffPeakOnly("p", true);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    expect(producer.stops).toBe(1);
    await fixture.scheduler.close();
    expect(producer.stops).toBe(1);
  });

  it("restarts an unflagged producer that had been stopped", async () => {
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new ControllablePeakSchedule(true), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootFlagged(fixture, producer);
    expect(producer.starts).toBe(0);

    await fixture.producerStates.setOffPeakOnly("p", false);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    expect(producer.starts).toBe(1);
    await fixture.scheduler.close();
    expect(producer.stops).toBe(1);
  });

  it("leaves the other producers alone", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const stopped = new RecordingProducer("stopped");
    const other = new RecordingProducer("other");
    fixture.scheduler.add(stopped);
    fixture.scheduler.add(other);
    await fixture.producerStates.setOffPeakOnly("stopped", true);
    await fixture.producerStates.setOffPeakOnly("other", true);
    await fixture.producerStates.setEnabled("stopped", false);
    await fixture.producerStates.setEnabled("other", false);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();

    await fixture.producerStates.setEnabled("stopped", true);
    fixture.scheduler.producerStateChanged("stopped");
    await flush();

    expect(stopped.starts).toBe(1);
    expect(other.starts).toBe(0);
    await fixture.scheduler.close();
  });

  it("ignores a producer it does not hold", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    await bootOne(fixture, new RecordingProducer("p"), false);

    fixture.scheduler.producerStateChanged("web-ui");
    await flush();

    expect(fixture.logger.ofLevel("error")).toHaveLength(0);
    await fixture.scheduler.close();
  });
});

describe("ProducerScheduler lifecycle", () => {
  it("ignores notifications that arrive before start has run", async () => {
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("p", true);
    await fixture.scheduler.startProducers(sink);

    fixture.scheduler.producerStateChanged("p");
    fixture.scheduler.pausedChanged();
    fixture.scheduler.peakHoursChanged(WINDOW);
    await flush();

    expect(producer.starts).toBe(0);
    expect(fixture.timer.armed).toHaveLength(0);
    await fixture.scheduler.start();
    expect(producer.starts).toBe(1);
    await fixture.scheduler.close();
  });

  it("runs start only once", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);

    await fixture.scheduler.start();

    expect(producer.starts).toBe(1);
    expect(fixture.timer.armed).toHaveLength(0);
    await fixture.scheduler.close();
  });

  it("logs a rejected start and retries it on the next evaluation", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    producer.startError = new Error("port is in use");
    fixture.scheduler.add(producer);
    await fixture.producerStates.setOffPeakOnly("p", true);
    await fixture.scheduler.startProducers(sink);

    await fixture.scheduler.start();

    // Not engaged: the rule still asks for it, and close has nothing to stop.
    expect(producer.starts).toBe(1);
    const errors = fixture.logger.ofLevel("error");
    expect(errors.some((entry) => entry.message === "producer failed to start" && entry.fields?.producerId === "p" && entry.fields?.error === "port is in use")).toBe(true);

    producer.startError = null;
    fixture.scheduler.pausedChanged();
    await flush();

    expect(producer.starts).toBe(2);
    expect(fixture.logger.ofLevel("info").filter((entry) => entry.message === "producer engaged")).toHaveLength(1);
    await fixture.scheduler.close();
    expect(producer.stops).toBe(1);
  });

  it("logs a rejected stop, retries it on the next evaluation, and stops the producer on close", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);

    producer.stopError = new Error("socket hang up");
    await fixture.producerStates.setEnabled("p", false);
    fixture.scheduler.producerStateChanged("p");
    await flush();

    // Still engaged as far as the scheduler knows, so the stop is retried.
    expect(producer.stops).toBe(1);
    expect(fixture.logger.ofLevel("error").some((entry) => entry.message === "producer failed to stop")).toBe(true);
    expect(fixture.logger.ofLevel("info").some((entry) => entry.message === "producer disengaged")).toBe(false);

    fixture.scheduler.producerStateChanged("p");
    await flush();
    expect(producer.stops).toBe(2);

    await fixture.scheduler.close();
    expect(producer.stops).toBe(3);
  });

  it("serializes overlapping triggers", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const slow = new RecordingProducer("slow");
    const quick = new RecordingProducer("quick");
    fixture.scheduler.add(slow);
    fixture.scheduler.add(quick);
    await fixture.producerStates.setOffPeakOnly("slow", true);
    await fixture.producerStates.setOffPeakOnly("quick", true);
    await fixture.producerStates.setEnabled("slow", false);
    await fixture.producerStates.setEnabled("quick", false);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();

    let releaseSlow: () => void = () => {};
    slow.startGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    await fixture.producerStates.setEnabled("slow", true);
    await fixture.producerStates.setEnabled("quick", true);
    fixture.scheduler.producerStateChanged("slow");
    fixture.scheduler.producerStateChanged("quick");
    await flush();

    // The first evaluation is held inside slow's start; the second waits.
    expect(slow.starts).toBe(1);
    expect(quick.starts).toBe(0);

    releaseSlow();
    await flush();

    expect(quick.starts).toBe(1);
    await fixture.scheduler.close();
    expect(slow.stops).toBe(1);
    expect(quick.stops).toBe(1);
  });

  it("stops every engaged producer exactly once on close", async () => {
    const fixture = buildFixture({ peakHours: null, schedule: new ControllablePeakSchedule(false), clock: new FixedClock(NOW) });
    const alwaysOn = new RecordingProducer("always-on");
    const flaggedEngaged = new RecordingProducer("flagged-engaged");
    const flaggedStopped = new RecordingProducer("flagged-stopped");
    fixture.scheduler.add(alwaysOn);
    fixture.scheduler.add(flaggedEngaged);
    fixture.scheduler.add(flaggedStopped);
    await fixture.producerStates.setOffPeakOnly("flagged-engaged", true);
    await fixture.producerStates.setOffPeakOnly("flagged-stopped", true);
    await fixture.producerStates.setEnabled("flagged-stopped", false);
    await fixture.scheduler.startProducers(sink);
    await fixture.scheduler.start();

    await fixture.scheduler.close();
    await fixture.scheduler.close();

    expect(alwaysOn.stops).toBe(1);
    expect(flaggedEngaged.stops).toBe(1);
    expect(flaggedStopped.stops).toBe(0);
  });

  it("cancels the boundary timer on close and ignores a timer that fires afterwards", async () => {
    const clock = new SteppingClock(new Date("2026-07-05T08:00:00Z"));
    const fixture = buildFixture({ peakHours: WINDOW, schedule: new IntlPeakSchedule(), clock });
    const producer = new RecordingProducer("p");
    await bootOne(fixture, producer, true);
    expect(fixture.timer.armed).toHaveLength(1);

    await fixture.scheduler.close();

    expect(fixture.timer.cleared).toHaveLength(1);
    clock.current = new Date("2026-07-05T09:00:00Z");
    fixture.timer.fire();
    await flush();
    expect(fixture.timer.armed).toHaveLength(1);
    expect(producer.starts).toBe(1);
  });
});

import { describe, it, expect } from "vitest";
import { MakeApp } from "../src/infra/main/make-app";
import { InMemoryEventStore } from "../src/infra/adapters/stores/in-memory-event-store";
import { InMemoryRunRepository } from "../src/infra/adapters/stores/in-memory-run-repository";
import { InMemoryConsumerStateRepository } from "../src/infra/adapters/stores/in-memory-consumer-state-repository";
import { InMemoryProducerStateRepository } from "../src/infra/adapters/stores/in-memory-producer-state-repository";
import { InMemoryPeakHoursRepository } from "../src/infra/adapters/stores/in-memory-peak-hours-repository";
import { noopLogger } from "../src/domain/ports/out/logger";
import { Consumer } from "../src/domain/entities/consumer";
import { InlineProducer } from "../src/infra/adapters/producers/inline/inline-producer";
import { Event } from "../src/domain/entities/event";
import { Run } from "../src/domain/entities/run";
import { success } from "../src/domain/result";
import { TypeRule, FixedClock, FakePeakSchedule } from "./helpers";
import type { Registrable } from "../src/domain/ports/in/registrable";
import type { Registration } from "../src/domain/ports/in/registration";
import type { Handler } from "../src/domain/ports/in/handler";
import type { Producer } from "../src/domain/ports/in/producer";
import type { EventSink } from "../src/domain/ports/in/event-sink";
import type { Run as RunEntity } from "../src/domain/entities/run";
import type { RunRepository } from "../src/domain/ports/out/run-repository";
import type { App } from "../src/infra/main/app";
import type { Result } from "../src/domain/result";
import type { EventHandlerError } from "../src/domain/exceptions/errors";

// A consumer that emits through its own InlineProducer, exactly like the
// deployment's agent consumers (pr-verify, pr-rework, ...): the emit works
// only once the producer-start phase of App.start() has completed. Production
// incident (2026-11-17): the off-peak drain at startup raced producer start
// and the resumed pr-verify run failed within two seconds with
// `InlineProducer "pr-verify" has not been started`.
class EmittingConsumer implements Registrable, Handler<unknown> {
  public readonly handled: string[] = [];
  private readonly producer = new InlineProducer("startup-order-producer");

  public constructor(private readonly onHandled: (runId: string) => void = () => {}) {}

  public register(registration: Registration): void {
    this.producer.register(registration);
    registration.addConsumer(
      new Consumer<unknown>("c-parked", new TypeRule("startup.order.ping"), this, [], []),
    );
  }

  public async handle(run: RunEntity<unknown>, _signal: AbortSignal): Promise<Result<void, EventHandlerError>> {
    this.handled.push(run.id);
    this.onHandled(run.id);
    await this.producer.emit(`emitted/${run.id}`, "startup.order.emitted", { runId: run.id });
    return success(undefined);
  }
}

describe("App startup order", () => {
  it("drains a parked WAIT_FOR_OFFPEAK run only after producers started, so the resumed handler can emit", async () => {
    const eventStore = new InMemoryEventStore();
    const runRepository = new InMemoryRunRepository();
    const consumerStates = new InMemoryConsumerStateRepository();
    const consumer = new EmittingConsumer();

    const app = MakeApp({
      eventStore,
      runRepository,
      consumerStateRepository: consumerStates,
      logger: noopLogger,
    });
    app.register(consumer);

    // A parked run from a previous process: its consumer opted into off-peak
    // deferral, the dispatcher parked it mid-peak, and the process restarted
    // before the window opened. No peak window is configured now, so
    // App.start()'s off-peak drain resumes the run.
    await consumerStates.setWaitForOffPeak("c-parked", true);
    const event = new Event<unknown>(
      "evt-parked-1",
      "test",
      "pe-parked-1",
      new Date("2026-11-17T08:57:00Z"),
      "startup.order.ping",
      {},
    );
    await eventStore.save(event);
    const parked = new Run<unknown>("run-parked-1", event, "c-parked");
    parked.markWaitingForOffPeak();
    await runRepository.save(parked);

    await app.start();
    await app.awaitRuns();

    const drained = await runRepository.getById("run-parked-1");
    expect(drained?.state).toBe("SUCCEEDED");
    expect(consumer.handled.length).toBeGreaterThanOrEqual(1);
    const emitted = await eventStore.existsByProducerKey("startup-order-producer", `emitted/${consumer.handled[0]}`);
    expect(emitted).toBe(true);

    await app.stop();
  });
});

const PARKED_EVENT_ID = "evt-parked-1";
const PARKED_RUN_ID = "run-parked-1";

/** A producer that only records when the scheduler starts and stops it, and
 * what state the run under test was in at each start. */
class RecordingProducer implements Registrable, Producer {
  public starts = 0;
  public stops = 0;
  public readonly runStatesAtStart: string[] = [];

  public constructor(
    public readonly producerId: string,
    private readonly runRepository: RunRepository,
    private readonly onStep: (step: string) => void,
  ) {}

  public register(registration: Registration): void {
    registration.addProducer(this);
  }

  public async start(_sink: EventSink): Promise<void> {
    this.starts += 1;
    const run = await this.runRepository.getById(PARKED_RUN_ID);
    this.runStatesAtStart.push(run.state);
    this.onStep("producer-started");
  }

  public async stop(): Promise<void> {
    this.stops += 1;
  }
}

interface OffPeakBootFixture {
  readonly app: App;
  readonly producer: RecordingProducer;
  readonly producerStates: InMemoryProducerStateRepository;
  readonly steps: string[];
}

function buildOffPeakBootFixture(options: { readonly peak: boolean; readonly onRunHandled: (step: string) => void }): OffPeakBootFixture {
  const steps: string[] = [];
  const runRepository = new InMemoryRunRepository();
  const producerStates = new InMemoryProducerStateRepository();
  const producer = new RecordingProducer("off-peak-only", runRepository, (step) => {
    steps.push(step);
  });
  // A window is configured so that the fake schedule's answer — and not the
  // absence of a window, which is off-peak all day — decides peak or not.
  const peakHoursRepository = new InMemoryPeakHoursRepository();
  void peakHoursRepository.set({ start: "00:00", end: "23:59", timezone: "UTC" });
  const app = MakeApp({
    eventStore: new InMemoryEventStore(),
    runRepository,
    consumerStateRepository: new InMemoryConsumerStateRepository(),
    producerStateRepository: producerStates,
    peakHoursRepository,
    peakSchedule: new FakePeakSchedule(options.peak),
    clock: new FixedClock(new Date("2026-11-17T08:57:00Z")),
    logger: noopLogger,
  });
  app.register(new EmittingConsumer((runId) => {
    options.onRunHandled(`run-handled:${runId}`);
  }));
  app.register(producer);
  return { app, producer, producerStates, steps };
}

/** A run left behind by a previous process: parked by the off-peak
 * deferral, or interrupted mid-flight. */
async function saveRunFromPreviousProcess(app: App, state: "WAIT_FOR_OFFPEAK" | "RUNNING"): Promise<void> {
  if (state === "WAIT_FOR_OFFPEAK") {
    await app.consumerStateRepository.setWaitForOffPeak("c-parked", true);
  }
  const event = new Event<unknown>(
    PARKED_EVENT_ID,
    "test",
    "pe-parked-1",
    new Date("2026-11-17T08:57:00Z"),
    "startup.order.ping",
    {},
  );
  await app.runRepository.save(new Run<unknown>(PARKED_RUN_ID, event, "c-parked", state, null));
}

describe("App startup order with an off-peak-only producer", () => {
  it("leaves a producer flagged off-peak-only stopped at boot while it is peak, and never stops what it never started", async () => {
    const { app, producer, producerStates } = buildOffPeakBootFixture({ peak: true, onRunHandled: () => {} });
    await producerStates.setOffPeakOnly("off-peak-only", true);

    await app.start();

    expect(producer.starts).toBe(0);
    await app.stop();
    expect(producer.stops).toBe(0);
  });

  it("engages a flagged producer off-peak only once the parked run has been resumed, and stops it on app.stop()", async () => {
    const { app, producer, producerStates } = buildOffPeakBootFixture({ peak: false, onRunHandled: () => {} });
    await saveRunFromPreviousProcess(app, "WAIT_FOR_OFFPEAK");
    await producerStates.setOffPeakOnly("off-peak-only", true);

    await app.start();
    await app.awaitRuns();

    expect(producer.starts).toBe(1);
    // The drain ran first: the run was no longer parked — here it had
    // already finished — when the producer was engaged.
    expect(producer.runStatesAtStart).toHaveLength(1);
    expect(producer.runStatesAtStart[0]).not.toBe("WAIT_FOR_OFFPEAK");
    expect((await app.runRepository.getById(PARKED_RUN_ID)).state).toBe("SUCCEEDED");
    await app.stop();
    expect(producer.stops).toBe(1);
  });

  it("starts an unflagged producer before the reconciler redispatches an interrupted run, as it always did", async () => {
    const { app, producer, producerStates, steps } = buildOffPeakBootFixture({
      peak: true,
      onRunHandled: (step) => {
        steps.push(step);
      },
    });
    await saveRunFromPreviousProcess(app, "RUNNING");
    await producerStates.setOffPeakOnly("off-peak-only", false);

    await app.start();
    await app.awaitRuns();

    expect(producer.starts).toBe(1);
    // The reconciler redispatches the interrupted run under a new run id.
    expect(steps).toHaveLength(2);
    expect(steps[0]).toBe("producer-started");
    expect(steps[1]?.startsWith("run-handled:")).toBe(true);
    expect(steps[1]).not.toBe(`run-handled:${PARKED_RUN_ID}`);
    await app.stop();
    expect(producer.stops).toBe(1);
  });
});

import { describe, it, expect, vi } from "vitest";

import { Event } from "../src/domain/entities/event";
import { Run } from "../src/domain/entities/run";
import { QuotaWait } from "../src/domain/entities/quota-wait";
import { Consumer } from "../src/domain/entities/consumer";
import {
  EventHandlerError,
  ModelQuotaExhaustedError,
  RunNotAbortableError,
  UnexpectedHandlerError,
  UnexpectedStateError,
} from "../src/domain/exceptions/errors";
import { RunDispatcher } from "../src/domain/interactors/run-dispatcher";
import { AbortRunInteractor } from "../src/domain/interactors/abort-run-interactor";
import { RestartRunInteractor } from "../src/domain/interactors/restart-run-interactor";
import { InterruptedRunReconciler } from "../src/domain/interactors/interrupted-run-reconciler";
import type { FinishedRun, RunCompletionHook } from "../src/domain/ports/out/run-completion-hook";
import type { Clock } from "../src/domain/ports/out/clock";
import type { Handler } from "../src/domain/ports/out/handler";
import { noopLogger, type Logger } from "../src/domain/ports/out/logger";
import { failure, success } from "../src/domain/result";
import type { Result } from "../src/domain/result";
import { InMemoryRunRepository } from "../src/infra/adapters/stores/in-memory-run-repository";
import { InMemoryConsumerStateRepository } from "../src/infra/adapters/stores/in-memory-consumer-state-repository";
import { InMemoryConsumerRegistry } from "../src/infra/adapters/registry/in-memory-consumer-registry";
import { InMemoryRunAbortRegistry } from "../src/infra/adapters/registry/in-memory-run-abort-registry";
import { NoOpEventLifecycleObserver } from "../src/infra/adapters/api/no-op-event-lifecycle-observer";
import { CompositeEventLifecycleObserver } from "../src/infra/adapters/api/composite-event-lifecycle-observer";
import { ConsumerRegistrable } from "../src/infra/adapters/consumers/consumer-registrable";
import { MakeApp } from "../src/infra/main/make-app";
import type { App } from "../src/infra/main/app";
import { RUN_QUOTA_WAIT, type RunQuotaWaitEventEmitter, type RunQuotaWaitPayload } from "../src/domain/events/run-quota-wait-event";
import { RunQuotaWaitEmitter } from "../src/infra/adapters/producers/inline/run-quota-wait-emitter";
import { InMemoryEventStore } from "../src/infra/adapters/stores/in-memory-event-store";
import {
  QuotaWaitScheduler,
  QUOTA_WAIT_RECHECK_MS,
} from "../src/infra/adapters/scheduling/quota-wait-scheduler";
import type { SchedulerTimer } from "../src/infra/adapters/scheduling/off-peak-scheduler";
import { buildDispatcher, FakeProducer, SequentialIdGenerator, TypeRule, waitFor } from "./helpers";

const T0 = new Date("2026-12-05T20:18:11.960Z");
const PROVIDER_ID = "zai-coding-plan";
const PROVIDER_MESSAGE = "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 06:14:06";
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

class SteppingClock implements Clock {
  public constructor(public when: Date) {}

  public now(): Date {
    return this.when;
  }

  public advance(ms: number): void {
    this.when = new Date(this.when.getTime() + ms);
  }
}

class RecordingCompletionHook implements RunCompletionHook {
  public readonly finished: FinishedRun[] = [];

  public async runFinished(finished: FinishedRun): Promise<void> {
    this.finished.push(finished);
  }
}

// Refuses for quota as many times as it is given a delay, each delay saying
// how far from now the provider claims its quota returns, then succeeds.
class QuotaRefusingHandler implements Handler<unknown> {
  public readonly calls: Run<unknown>[] = [];

  public constructor(
    private readonly refusals: readonly number[],
    private readonly clock: Clock,
    private readonly flatten: boolean,
  ) {}

  public async handle(run: Run<unknown>): Promise<Result<void, EventHandlerError>> {
    this.calls.push(run);
    const resumeInMs = this.refusals[this.calls.length - 1];
    if (resumeInMs === undefined) {
      return success(undefined);
    }
    const resetAt = new Date(this.clock.now().getTime() + resumeInMs);
    const quota = new ModelQuotaExhaustedError(resetAt, resetAt, PROVIDER_ID, PROVIDER_MESSAGE);
    // Thrown out of the handler and wrapped by the dispatcher, as a handler
    // that lets the error propagate; or flattened into a message, as a
    // handler that returns failure(new EventHandlerError(cause.message)).
    if (this.flatten) {
      return failure(new EventHandlerError(quota.message));
    }
    throw quota;
  }
}

// An event the handler notes and does nothing with.
class NotingHandler implements Handler<unknown> {
  public readonly events: Event<unknown>[] = [];

  public async handle(run: Run<unknown>): Promise<Result<void, EventHandlerError>> {
    this.events.push(run.event);
    return success(undefined);
  }
}

class RecordingEmitter implements RunQuotaWaitEventEmitter {
  public readonly emitted: Array<{ producerEventId: string; type: string; payload: unknown }> = [];

  public async emit(producerEventId: string, type: string, payload: unknown): Promise<void> {
    this.emitted.push({ producerEventId, type, payload });
  }
}

class OtherFailingHandler implements Handler<unknown> {
  public readonly calls: Run<unknown>[] = [];

  public constructor(private readonly outcome: Result<void, EventHandlerError>) {}

  public async handle(run: Run<unknown>): Promise<Result<void, EventHandlerError>> {
    this.calls.push(run);
    return this.outcome;
  }
}

interface FixtureOptions {
  readonly refusals: readonly number[];
  readonly flatten?: boolean;
  readonly quotaWaitTimeoutMs?: number;
}

function buildFixture(options: FixtureOptions): {
  readonly clock: SteppingClock;
  readonly runRepository: InMemoryRunRepository;
  readonly consumerRegistry: InMemoryConsumerRegistry;
  readonly consumerStateRepository: InMemoryConsumerStateRepository;
  readonly completionHook: RecordingCompletionHook;
  readonly handler: QuotaRefusingHandler;
  readonly observer: CompositeEventLifecycleObserver;
  readonly dispatcher: RunDispatcher;
} {
  const clock = new SteppingClock(T0);
  const runRepository = new InMemoryRunRepository();
  const consumerRegistry = new InMemoryConsumerRegistry();
  const consumerStateRepository = new InMemoryConsumerStateRepository();
  const completionHook = new RecordingCompletionHook();
  const handler = new QuotaRefusingHandler(options.refusals, clock, options.flatten ?? false);
  const observer = new CompositeEventLifecycleObserver();
  const dispatcher = buildDispatcher({
    runRepository,
    idGenerator: new SequentialIdGenerator(),
    observer,
    clock,
    consumerRegistry,
    consumerStateRepository,
    completionHook,
    quotaWaitTimeoutMs: options.quotaWaitTimeoutMs,
  });
  consumerRegistry.register(new Consumer<unknown>("c-1", new TypeRule("foo"), handler, [], []));
  return { clock, runRepository, consumerRegistry, consumerStateRepository, completionHook, handler, observer, dispatcher };
}

function event(id = "evt-1"): Event<unknown> {
  return new Event<unknown>(id, "p-1", `pevt-${id}`, T0, "foo", {});
}

function at(msFromT0: number): Date {
  return new Date(T0.getTime() + msFromT0);
}

describe("ModelQuotaExhaustedError", () => {
  it("writes a message that reads back as the same error", () => {
    const error = new ModelQuotaExhaustedError(at(2 * HOUR), at(2 * HOUR), PROVIDER_ID, PROVIDER_MESSAGE);
    expect(error).toBeInstanceOf(EventHandlerError);
    expect(error.message).toBe(
      `opencode provider quota exhausted: next attempt at ${at(2 * HOUR).toISOString()}; ` +
        `quota resets at ${at(2 * HOUR).toISOString()} (${PROVIDER_ID}): ${PROVIDER_MESSAGE}`,
    );
    expect(ModelQuotaExhaustedError.fromMessage(error.message)).toEqual(error);
  });

  it("reads back a refusal that stated no reset as one", () => {
    const error = new ModelQuotaExhaustedError(at(5 * MINUTE), null, "openai", "You exceeded your current quota.");
    expect(error.message).toBe(
      `opencode provider quota exhausted: next attempt at ${at(5 * MINUTE).toISOString()}; no reset stated (openai): You exceeded your current quota.`,
    );
    expect(ModelQuotaExhaustedError.fromMessage(error.message)).toEqual(error);
  });

  it("reads the error out of a longer text a handler flattened it into", () => {
    const error = new ModelQuotaExhaustedError(at(2 * HOUR), at(2 * HOUR), PROVIDER_ID, PROVIDER_MESSAGE);
    const flattened = `Unexpected error thrown by handler: ${error.message}`;
    expect(ModelQuotaExhaustedError.fromMessage(flattened)).toEqual(error);
  });

  it("reads back a provider id the format had to escape", () => {
    const error = new ModelQuotaExhaustedError(at(HOUR), null, "zai (plan)", "limit");
    expect(ModelQuotaExhaustedError.fromMessage(error.message)?.providerId).toBe("zai (plan)");
  });

  it("returns null for a message that is not one of its own", () => {
    expect(ModelQuotaExhaustedError.fromMessage("opencode model stream appeared stalled: cumulative model-idle")).toBeNull();
    // The provider's words alone say nothing: only the engine's error does.
    expect(ModelQuotaExhaustedError.fromMessage(PROVIDER_MESSAGE)).toBeNull();
    expect(
      ModelQuotaExhaustedError.fromMessage("opencode provider quota exhausted: next attempt at yesterday (zai): limit"),
    ).toBeNull();
  });
});

describe("RunDispatcher parks a run whose model provider ran out of quota", () => {
  it("parks the run in WAIT_FOR_QUOTA until the stated reset, instead of failing it", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR] });
    const consumer = fixture.consumerRegistry.all()[0];

    const run = await fixture.dispatcher.dispatch(event(), consumer);

    expect(run.state).toBe("WAIT_FOR_QUOTA");
    expect(run.failure).toBeNull();
    expect(run.finishedAt).toBeNull();
    expect(run.startedAt).toEqual(T0);
    expect(run.quotaWait).toEqual(new QuotaWait(at(2 * HOUR), at(2 * HOUR), T0, 1, PROVIDER_ID, PROVIDER_MESSAGE));
    // A parked run has not finished: nothing is reclaimed for it.
    expect(fixture.completionHook.finished).toEqual([]);
    expect(fixture.handler.calls).toHaveLength(1);
    const persisted = await fixture.runRepository.getById(run.id);
    expect(persisted.state).toBe("WAIT_FOR_QUOTA");
    expect(persisted.quotaWait).toEqual(run.quotaWait);
  });

  it("recognizes the refusal a handler flattened into its failure message", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR], flatten: true });

    const run = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);

    expect(run.state).toBe("WAIT_FOR_QUOTA");
    expect(run.quotaWait?.resumeAt).toEqual(at(2 * HOUR));
  });

  it("resume starts the handler again on the same run, which then finishes", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);

    fixture.clock.advance(2 * HOUR);
    const resumed = await fixture.dispatcher.resume(parked.id);

    expect(resumed?.state).toBe("SUCCEEDED");
    expect(resumed?.id).toBe(parked.id);
    expect(resumed?.failure).toBeNull();
    expect(resumed?.startedAt).toEqual(T0);
    expect(resumed?.finishedAt).toEqual(at(2 * HOUR));
    expect(fixture.handler.calls.map((call) => call.id)).toEqual([parked.id, parked.id]);
    // The record stays on the run once it resumed; the state says it is no longer waiting.
    expect(resumed?.quotaWait).toEqual(parked.quotaWait);
    expect(fixture.completionHook.finished).toMatchObject([{ runId: parked.id, state: "SUCCEEDED" }]);
  });

  it("parks again at the next refusal, counting the wait from the first park", async () => {
    const fixture = buildFixture({ refusals: [30 * MINUTE, 30 * MINUTE] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    expect(parked.quotaWait).toEqual(new QuotaWait(at(30 * MINUTE), at(30 * MINUTE), T0, 1, PROVIDER_ID, PROVIDER_MESSAGE));

    fixture.clock.advance(30 * MINUTE);
    const again = await fixture.dispatcher.resume(parked.id);

    expect(again?.state).toBe("WAIT_FOR_QUOTA");
    expect(again?.quotaWait).toEqual(new QuotaWait(at(60 * MINUTE), at(60 * MINUTE), T0, 2, PROVIDER_ID, PROVIDER_MESSAGE));
    expect(fixture.handler.calls).toHaveLength(2);
    expect(fixture.completionHook.finished).toEqual([]);
  });

  it("fails the run once the quota has kept it waiting for the whole quota-wait bound", async () => {
    const fixture = buildFixture({ refusals: [5 * HOUR, 5 * HOUR, 5 * HOUR], quotaWaitTimeoutMs: HOUR });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    // Never woken past the bound: the resume is held back to the deadline.
    expect(parked.quotaWait?.resumeAt).toEqual(at(HOUR));

    fixture.clock.advance(HOUR);
    const outcome = await fixture.dispatcher.resume(parked.id);

    expect(outcome?.state).toBe("FAILED");
    expect(outcome?.failure?.errorName).toBe("ModelQuotaExhaustedError");
    expect(outcome?.failure?.message).toBe(
      `provider quota did not return within ${HOUR}ms of waiting (${PROVIDER_ID}): ${PROVIDER_MESSAGE}`,
    );
    expect(outcome?.finishedAt).toEqual(at(HOUR));
    expect(fixture.handler.calls).toHaveLength(2);
    expect(fixture.completionHook.finished).toMatchObject([{ runId: parked.id, state: "FAILED" }]);
  });

  it("resumeDetached takes the run up and runs it on the detached track", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);

    fixture.clock.advance(HOUR);
    const outcome = await fixture.dispatcher.resumeDetached(parked.id);

    expect(outcome).toEqual({ kind: "resumed" });
    await fixture.dispatcher.awaitDetached();
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
  });

  it("leaves the run parked while its consumer is disabled, and takes it up once re-enabled", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    await fixture.consumerStateRepository.setEnabled("c-1", false);

    fixture.clock.advance(HOUR);
    const outcome = await fixture.dispatcher.resumeDetached(parked.id);

    expect(outcome).toEqual({ kind: "left-parked" });
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(fixture.handler.calls).toHaveLength(1);

    await fixture.consumerStateRepository.setEnabled("c-1", true);
    expect(await fixture.dispatcher.resumeDetached(parked.id)).toEqual({ kind: "resumed" });
    await fixture.dispatcher.awaitDetached();
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
  });

  it("fails the parked run when its consumer is no longer registered", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    (fixture.consumerRegistry as unknown as { consumers: Consumer<unknown>[] }).consumers = [];

    const outcome = await fixture.dispatcher.resumeDetached(parked.id);

    expect(outcome.kind).toBe("failed");
    const stored = await fixture.runRepository.getById(parked.id);
    expect(stored.state).toBe("FAILED");
    expect(stored.failure?.message).toMatch(/no longer registered/);
    expect(outcome.run).toBe(stored);
  });

  it("reports a run that is no longer parked instead of running it again", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    await fixture.dispatcher.abortParked(parked);

    expect(await fixture.dispatcher.resumeDetached(parked.id)).toEqual({ kind: "not-parked" });
    expect(await fixture.dispatcher.resume(parked.id)).toBeNull();
    expect(fixture.handler.calls).toHaveLength(1);
  });

  it("still fails a run whose handler ends on any other error", async () => {
    const runRepository = new InMemoryRunRepository();
    const clock = new SteppingClock(T0);
    // The provider's own words, as a plain handler failure: not the engine's error.
    const handler = new OtherFailingHandler(failure(new EventHandlerError(PROVIDER_MESSAGE)));
    const dispatcher = buildDispatcher({ runRepository, idGenerator: new SequentialIdGenerator(), clock });
    const consumer = new Consumer<unknown>("c-1", new TypeRule("foo"), handler, [], []);

    const run = await dispatcher.dispatch(event(), consumer);

    expect(run.state).toBe("FAILED");
    expect(run.failure?.message).toBe(PROVIDER_MESSAGE);
  });
});

describe("aborting and restarting a quota-parked run", () => {
  it("abortParked ends the run where it stands and runs the completion hook for it", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);

    const aborted = await fixture.dispatcher.abortParked(parked);

    expect(aborted.state).toBe("ABORTED");
    expect(aborted.failure).toBeNull();
    expect(aborted.finishedAt).toEqual(T0);
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("ABORTED");
    // The handler ran and may hold a worktree: it is reclaimed as for any ended run.
    expect(fixture.completionHook.finished).toMatchObject([{ runId: parked.id, state: "ABORTED" }]);
    expect(fixture.handler.calls).toHaveLength(1);
  });

  it("abortParked refuses a run that is not parked", async () => {
    const fixture = buildFixture({ refusals: [] });
    const succeeded = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    await expect(fixture.dispatcher.abortParked(succeeded)).rejects.toBeInstanceOf(UnexpectedStateError);
  });

  it("AbortRunInteractor aborts a quota-parked run without invoking the handler", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    const abort = new AbortRunInteractor(fixture.runRepository, new InMemoryRunAbortRegistry(), fixture.dispatcher);

    const aborted = await abort.abort(parked.id);

    expect(aborted.state).toBe("ABORTED");
    expect(fixture.handler.calls).toHaveLength(1);
    expect(fixture.completionHook.finished).toMatchObject([{ runId: parked.id, state: "ABORTED" }]);
    await expect(abort.abort(parked.id)).rejects.toBeInstanceOf(RunNotAbortableError);
  });

  it("RestartRunInteractor retires the parked run and dispatches a fresh one in its place", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    const restart = new RestartRunInteractor(
      fixture.runRepository,
      fixture.consumerRegistry,
      fixture.consumerStateRepository,
      fixture.dispatcher,
    );

    const fresh = await restart.restart(parked.id);
    await fixture.dispatcher.awaitDetached();

    expect(fresh.id).not.toBe(parked.id);
    expect(fresh.event.id).toBe(parked.event.id);
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("ABORTED");
    // The parked run would have woken by itself and done the work a second time.
    expect(await fixture.dispatcher.resume(parked.id)).toBeNull();
    expect((await fixture.runRepository.getById(fresh.id)).state).toBe("SUCCEEDED");
    // The parked run's resources are released as it is retired, the fresh run's as it ends.
    expect(fixture.completionHook.finished).toMatchObject([
      { runId: parked.id, state: "ABORTED" },
      { runId: fresh.id, state: "SUCCEEDED" },
    ]);
  });

  it("InterruptedRunReconciler leaves a quota-parked run alone", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    const reconciler = new InterruptedRunReconciler(
      fixture.runRepository,
      new NoOpEventLifecycleObserver(),
      fixture.clock,
      fixture.consumerRegistry,
      fixture.consumerStateRepository,
      fixture.dispatcher,
      noopLogger,
    );

    expect(await reconciler.reconcile()).toBe(0);

    const stored = await fixture.runRepository.getById(parked.id);
    expect(stored.state).toBe("WAIT_FOR_QUOTA");
    expect(fixture.handler.calls).toHaveLength(1);
  });
});

class FakeSchedulerTimer implements SchedulerTimer {
  private nextId = 1;
  private readonly scheduled = new Map<number, { readonly delayMs: number; readonly callback: () => void }>();

  public setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId;
    this.nextId += 1;
    this.scheduled.set(id, { delayMs: ms, callback });
    return id;
  }

  public clearTimeout(handle: unknown): void {
    this.scheduled.delete(handle as number);
  }

  public armedDelays(): number[] {
    return [...this.scheduled.values()].map((entry) => entry.delayMs);
  }

  // Fires every armed timer, as the passing of their delays would.
  public async fire(): Promise<void> {
    const due = [...this.scheduled.values()];
    this.scheduled.clear();
    for (const entry of due) {
      entry.callback();
    }
  }
}

describe("QuotaWaitScheduler", () => {
  function buildScheduled(fixture: ReturnType<typeof buildFixture>): { scheduler: QuotaWaitScheduler; timer: FakeSchedulerTimer } {
    const timer = new FakeSchedulerTimer();
    const scheduler = new QuotaWaitScheduler(fixture.dispatcher, fixture.runRepository, fixture.clock, noopLogger, timer);
    fixture.observer.add(scheduler);
    return { scheduler, timer };
  }

  it("arms one timer for the instant a park records, and wakes the run when it comes", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR] });
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    expect(timer.armedDelays()).toEqual([]);

    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    expect(timer.armedDelays()).toEqual([2 * HOUR]);

    fixture.clock.advance(2 * HOUR);
    await timer.fire();
    await waitFor(() => (fixture.handler.calls.length === 2 ? true : undefined));
    await fixture.dispatcher.awaitDetached();

    expect((await fixture.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
    expect(timer.armedDelays()).toEqual([]);
  });

  it("leaves the run parked when the timer fires before its instant, and re-arms for what remains", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR] });
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);

    fixture.clock.advance(2 * HOUR - MINUTE);
    await timer.fire();

    expect((await fixture.runRepository.getById(parked.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(fixture.handler.calls).toHaveLength(1);
    expect(timer.armedDelays()).toEqual([MINUTE]);
  });

  it("keeps one timer, for the earliest instant among the parked runs", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR, 30 * MINUTE] });
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    const first = await fixture.dispatcher.dispatch(event("evt-1"), fixture.consumerRegistry.all()[0]);
    expect(timer.armedDelays()).toEqual([2 * HOUR]);

    // A later park with an earlier instant moves the timer up.
    const second = await fixture.dispatcher.dispatch(event("evt-2"), fixture.consumerRegistry.all()[0]);
    expect(timer.armedDelays()).toEqual([30 * MINUTE]);

    fixture.clock.advance(30 * MINUTE);
    await timer.fire();
    await waitFor(() => (fixture.handler.calls.length === 3 ? true : undefined));
    await fixture.dispatcher.awaitDetached();

    // Only the second run was due; the first keeps its own instant.
    expect((await fixture.runRepository.getById(second.id)).state).toBe("SUCCEEDED");
    expect((await fixture.runRepository.getById(first.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(timer.armedDelays()).toEqual([2 * HOUR - 30 * MINUTE]);
  });

  it("drops a run that stops being parked, and disarms once none is left", async () => {
    const fixture = buildFixture({ refusals: [2 * HOUR] });
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    expect(timer.armedDelays()).toHaveLength(1);

    await fixture.dispatcher.abortParked(parked);

    expect(timer.armedDelays()).toEqual([]);
  });

  it("reads the runs parked before a restart: the overdue one is woken at once, the other at its instant", async () => {
    const fixture = buildFixture({ refusals: [30 * MINUTE, 2 * HOUR] });
    const overdue = await fixture.dispatcher.dispatch(event("evt-1"), fixture.consumerRegistry.all()[0]);
    const later = await fixture.dispatcher.dispatch(event("evt-2"), fixture.consumerRegistry.all()[0]);

    // A restart: the scheduler that starts knows nothing of the runs the
    // previous process parked, and an hour has passed since.
    fixture.clock.advance(HOUR);
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    await waitFor(() => (fixture.handler.calls.length === 3 ? true : undefined));
    await fixture.dispatcher.awaitDetached();

    expect((await fixture.runRepository.getById(overdue.id)).state).toBe("SUCCEEDED");
    expect((await fixture.runRepository.getById(later.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(timer.armedDelays()).toEqual([HOUR]);
  });

  it("looks again later at a run whose time came while its consumer is disabled", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    await fixture.consumerStateRepository.setEnabled("c-1", false);
    fixture.clock.advance(HOUR);
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();

    expect((await fixture.runRepository.getById(parked.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(fixture.handler.calls).toHaveLength(1);
    expect(timer.armedDelays()).toEqual([QUOTA_WAIT_RECHECK_MS]);

    await fixture.consumerStateRepository.setEnabled("c-1", true);
    fixture.clock.advance(QUOTA_WAIT_RECHECK_MS);
    await timer.fire();
    await waitFor(() => (fixture.handler.calls.length === 2 ? true : undefined));
    await fixture.dispatcher.awaitDetached();
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
  });

  it("cancels its timer on close and ignores runs parked afterwards", async () => {
    const fixture = buildFixture({ refusals: [HOUR] });
    const { scheduler, timer } = buildScheduled(fixture);
    await scheduler.start();
    const parked = await fixture.dispatcher.dispatch(event(), fixture.consumerRegistry.all()[0]);
    expect(timer.armedDelays()).toEqual([HOUR]);

    await scheduler.close();
    fixture.clock.advance(HOUR);
    await timer.fire();

    expect(timer.armedDelays()).toEqual([]);
    expect((await fixture.runRepository.getById(parked.id)).state).toBe("WAIT_FOR_QUOTA");
    expect(fixture.handler.calls).toHaveLength(1);
  });
});

describe("an app waits for provider quota", () => {
  // An app whose producer emits one event at start, with the handler under
  // test registered for it. Returns the app and the id of that event.
  function buildApp(clock: SteppingClock, handler: Handler<unknown>, stores: { eventStore: InMemoryEventStore; runRepository: InMemoryRunRepository }) {
    const app = MakeApp({ ...stores, idGenerator: new SequentialIdGenerator(), clock });
    app.register(new ConsumerRegistrable(new Consumer<unknown>("c-1", new TypeRule("foo"), handler, [], [])));
    const emitted = event();
    app.register(new FakeProducer("p-1", [emitted]));
    return { app, eventId: emitted.id };
  }

  async function onlyRunOf(app: App, eventId: string): Promise<Run<unknown>> {
    const listed = await app.runRepository.listByEventId(eventId, { limit: 10, offset: 0 });
    expect(listed.items).toHaveLength(1);
    return listed.items[0];
  }

  it("parks the run when the quota runs out and has finished it by the time the quota returned", async () => {
    vi.useFakeTimers();
    try {
      const clock = new SteppingClock(T0);
      const handler = new QuotaRefusingHandler([2 * HOUR], clock, false);
      const { app, eventId } = buildApp(clock, handler, { eventStore: new InMemoryEventStore(), runRepository: new InMemoryRunRepository() });
      const watcher = new NotingHandler();
      app.register(new ConsumerRegistrable(new Consumer<unknown>("watcher", new TypeRule(RUN_QUOTA_WAIT), watcher, [], [])));

      await app.start();
      const parked = await onlyRunOf(app, eventId);
      expect(parked.state).toBe("WAIT_FOR_QUOTA");
      // The park was announced as an event, for whatever watches the chain.
      await app.awaitRuns();
      expect(watcher.events.map((announced) => announced.type)).toEqual([RUN_QUOTA_WAIT]);
      expect(watcher.events[0].payload).toMatchObject({ runId: parked.id, consumerId: "c-1", attempts: 1 });

      clock.advance(2 * HOUR);
      await vi.advanceTimersByTimeAsync(2 * HOUR);
      await app.awaitRuns();

      expect((await app.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
      expect(handler.calls).toHaveLength(2);
      await app.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes at its start a run an earlier process parked and whose instant passed meanwhile", async () => {
    const clock = new SteppingClock(T0);
    const handler = new QuotaRefusingHandler([HOUR], clock, false);
    const stores = { eventStore: new InMemoryEventStore(), runRepository: new InMemoryRunRepository() };
    const first = buildApp(clock, handler, stores);
    await first.app.start();
    const parked = await onlyRunOf(first.app, first.eventId);
    expect(parked.state).toBe("WAIT_FOR_QUOTA");
    await first.app.stop();

    clock.advance(HOUR + MINUTE);
    // The producer finds its event already stored and emits nothing new.
    const second = buildApp(clock, handler, stores);
    await second.app.start();
    await second.app.awaitRuns();

    expect((await stores.runRepository.getById(parked.id)).state).toBe("SUCCEEDED");
    expect(handler.calls).toHaveLength(2);
    await second.app.stop();
  });
});


describe("RunQuotaWaitEmitter", () => {
  const quotaWait = new QuotaWait(at(2 * HOUR), at(2 * HOUR), T0, 1, PROVIDER_ID, PROVIDER_MESSAGE);

  function parkedRun(quotaWait: QuotaWait | null, state: Run<unknown>["state"] = "WAIT_FOR_QUOTA"): Run<unknown> {
    return new Run<unknown>("run-1", event(), "c-1", state, null, T0, null, quotaWait);
  }

  it("announces the first park of a run as run.quota_wait, saying until when it waits", async () => {
    const emitter = new RecordingEmitter();
    const run = parkedRun(quotaWait);

    new RunQuotaWaitEmitter(emitter, noopLogger).runStateChanged(run);
    await Promise.resolve();

    expect(emitter.emitted).toEqual([
      {
        producerEventId: "run-1/quota-wait/1",
        type: RUN_QUOTA_WAIT,
        payload: {
          runId: "run-1",
          consumerId: "c-1",
          resumeAt: at(2 * HOUR).toISOString(),
          resetAt: at(2 * HOUR).toISOString(),
          since: T0.toISOString(),
          attempts: 1,
          providerId: PROVIDER_ID,
          message: PROVIDER_MESSAGE,
        } satisfies RunQuotaWaitPayload,
      },
    ]);
  });

  it("announces a later park only when the provider named a new instant for its quota", async () => {
    const emitter = new RecordingEmitter();
    const emitterUnderTest = new RunQuotaWaitEmitter(emitter, noopLogger);

    // Retried on a period: the first park was announced; the retries are not news.
    emitterUnderTest.runStateChanged(parkedRun(new QuotaWait(at(25 * MINUTE), null, T0, 2, "openai", "quota")));
    // Still exhausted when it was expected back, with a new reset: news.
    emitterUnderTest.runStateChanged(parkedRun(new QuotaWait(at(5 * HOUR), at(5 * HOUR), T0, 3, PROVIDER_ID, PROVIDER_MESSAGE)));
    await Promise.resolve();

    expect(emitter.emitted.map((entry) => entry.producerEventId)).toEqual(["run-1/quota-wait/3"]);
  });

  it("announces nothing for a run that is not parking for quota", async () => {
    const emitter = new RecordingEmitter();
    const emitterUnderTest = new RunQuotaWaitEmitter(emitter, noopLogger);

    emitterUnderTest.runStateChanged(parkedRun(quotaWait, "RUNNING"));
    emitterUnderTest.runStateChanged(parkedRun(quotaWait, "SUCCEEDED"));
    emitterUnderTest.runStateChanged(parkedRun(null, "WAIT_FOR_OFFPEAK"));

    expect(emitter.emitted).toEqual([]);
  });

  it("logs an announcement that cannot be emitted, and never throws into the park", async () => {
    const emitter: RunQuotaWaitEventEmitter = {
      emit: async () => {
        throw new Error("producer not started");
      },
    };
    const logger = new RecordingLogger();

    new RunQuotaWaitEmitter(emitter, logger).runStateChanged(parkedRun(quotaWait));
    await vi.waitFor(() => {
      expect(logger.errors).toHaveLength(1);
    });

    expect(logger.errors[0]).toMatch(/failed to announce/);
  });
});

class RecordingLogger implements Logger {
  public readonly errors: string[] = [];

  public debug(): void {}

  public info(): void {}

  public warn(): void {}

  public error(_source: string, message: string): void {
    this.errors.push(message);
  }

  public log(): void {}
}

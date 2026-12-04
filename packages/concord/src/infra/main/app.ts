import type { EventSink } from "../../domain/ports/in/event-sink";
import type { Registrable } from "../../domain/ports/in/registrable";
import type { EventTemplate } from "../../domain/ports/in/event-template";
import type { RequestRunInput } from "../../domain/ports/in/request-run-input";
import type { SubmitRunInput } from "../../domain/ports/in/submit-run-input";
import type { RecordRunUpdate } from "../../domain/ports/in/record-run-update";
import type { IdGenerator } from "../../domain/ports/out/id-generator";
import type { Clock } from "../../domain/ports/out/clock";
import type { RunRepository } from "../../domain/ports/out/run-repository";
import type { FormRepository } from "../../domain/ports/out/form-repository";
import type { EventLifecycleObserver } from "../../domain/ports/out/event-lifecycle-observer";
import type { ConsumerRegistry } from "../../domain/ports/out/consumer-registry";
import type { ConsumerStateRepository } from "../../domain/ports/out/consumer-state-repository";
import type { ContextResolver } from "../../domain/ports/out/context-resolver";
import type { ConsumerConfigResolver } from "../../domain/ports/out/consumer-config-resolver";
import type { ConsumerSecretResolver } from "../../domain/ports/out/consumer-secret-resolver";
import type { Logger } from "../../domain/ports/out/logger";
import type { RunActivityEmitter } from "../adapters/opencode/run-activity-emitter";
import type { WidgetRegistry } from "../adapters/widgets/widget-registry";
import type { PullRequestLifecycleStore } from "../adapters/producers/github/pull-request-lifecycle-store";
import type { WorktreeLeases } from "../adapters/git/worktree-lease-registry";
import { RunDispatcher } from "../../domain/interactors/run-dispatcher";
import { InterruptedRunReconciler } from "../../domain/interactors/interrupted-run-reconciler";
import { InMemoryConsumerRegistry } from "../adapters/registry/in-memory-consumer-registry";
import type { InMemoryProducerRegistry } from "../adapters/registry/in-memory-producer-registry";
import type { InMemoryEventTemplateRegistry } from "../adapters/registry/in-memory-event-template-registry";
import type { Closeable } from "./closeable";
import type { Startable } from "./startable";
import type { ProducerScheduler } from "../adapters/scheduling/producer-scheduler";
import { RegistrationContext } from "./registration-context";

export class App {
  private readonly interruptedRunReconciler: InterruptedRunReconciler;

  public constructor(
    private readonly eventSink: EventSink,
    public readonly registry: InMemoryConsumerRegistry,
    public readonly producerRegistry: InMemoryProducerRegistry,
    public readonly eventTemplateRegistry: InMemoryEventTemplateRegistry,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
    public readonly contexts: ContextResolver,
    public readonly consumerConfigResolver: ConsumerConfigResolver,
    public readonly consumerSecretResolver: ConsumerSecretResolver,
    public readonly runRepository: RunRepository,
    observer: EventLifecycleObserver,
    public readonly logger: Logger,
    public readonly requestRunInput: RequestRunInput,
    public readonly recordRunUpdate: RecordRunUpdate,
    public readonly submitRunInput: SubmitRunInput,
    public readonly formRepository: FormRepository,
    public readonly runActivityEmitter: RunActivityEmitter,
    public readonly widgetRegistry: WidgetRegistry,
    private readonly runDispatcher: RunDispatcher,
    // The single owner of producer start and stop: every producer
    // registered here is handed to it, and it decides when each one runs.
    private readonly producerScheduler: ProducerScheduler,
    private readonly closeables: Closeable[] = [],
    private readonly startables: Startable[] = [],
    public readonly pullRequestLifecycleStore: PullRequestLifecycleStore,
    // The instance the dispatcher consults, exposed so a composition can ask
    // whether a consumer is enabled.
    public readonly consumerStateRepository: ConsumerStateRepository,
    public readonly worktreeLeases: WorktreeLeases,
    private readonly postProducerStartables: Startable[] = [],
  ) {
    this.interruptedRunReconciler = new InterruptedRunReconciler(
      runRepository,
      observer,
      clock,
      registry,
      consumerStateRepository,
      runDispatcher,
      logger,
    );
  }

  public register(registrable: Registrable): void {
    const context = new RegistrationContext(this.idGenerator, this.clock, this.contexts);
    registrable.register(context);
    for (const producer of context.producers) {
      this.producerScheduler.add(producer);
      this.producerRegistry.register({ producerId: producer.producerId, disableable: true });
    }
    for (const consumer of context.consumers) {
      this.registry.register(consumer);
    }
    for (const template of context.eventTemplates) {
      this.eventTemplateRegistry.register(template);
    }
  }

  public async start(): Promise<void> {
    // Snapshot orphaned runs (RUNNING/PENDING_INPUT left by a previous
    // process) BEFORE anything in this one can dispatch, so the reconcile
    // below never races runs this process legitimately started.
    const orphans = await this.interruptedRunReconciler.collectOrphans();
    // Bind the HTTP server (and the rest of the startables) BEFORE starting
    // producers. A producer's first poll can emit an event whose dispatch
    // SignalEventInteractor awaits to completion; if that consumer run is slow
    // (an agent run, or one stuck in a retry loop) and the HTTP server has not
    // bound yet, the API — and login — stays down until the run finishes.
    // Binding first keeps the API reachable no matter how long a
    // producer-triggered run takes.
    await Promise.allSettled(this.startables.map((service) => service.start()));
    // The producer scheduler starts every producer whose off-peak-only flag
    // is not set and leaves the flagged ones stopped; it logs a failed start.
    await this.producerScheduler.startProducers(this.eventSink);
    // Resume work — interrupted-run reconcile and the off-peak drain — only
    // in a fully started app. Both re-drive consumer runs, and a resumed
    // handler can emit through its InlineProducer, which requires the
    // producer-start phase above to have completed: draining earlier fails
    // the resumed run within seconds with "InlineProducer … has not been
    // started" (observed in production 2026-11-17: an off-peak-parked
    // verification run drained at startup raced producer start and died two
    // seconds in). The reconciler redispatches on the detached track, so a
    // slow resumed run no longer blocks this call either.
    await this.interruptedRunReconciler.reconcile(orphans);
    // One after the other, in order: the off-peak drain comes first, and the
    // producer scheduler last, so flagged producers are engaged only once
    // the interrupted runs are reconciled and the parked runs drained. A
    // failing one is left to its own logging, as it was when they started
    // together.
    for (const service of this.postProducerStartables) {
      await service.start().catch(() => undefined);
    }
  }

  public async stop(): Promise<void> {
    // The scheduler cancels its boundary timer and stops every engaged
    // producer before any resource a producer still uses is closed.
    await this.producerScheduler.close();
    await Promise.allSettled(this.closeables.map((resource) => resource.close()));
  }

  // Awaits all in-flight detached runs, including any that are spawned
  // transitively by their handlers (a detached run's handler may emit events
  // that dispatch further detached runs). Useful for tests that emit an event
  // synchronously and then need to assert state produced by downstream runs
  // triggered from within the handler.
  //
  // Deliberately NOT called from stop(): a stuck run (the failure mode this
  // fix exists to recover from) would make shutdown hang until systemd's
  // TimeoutStopSec force-kills the process. InterruptedRunReconciler already
  // transitions in-flight runs to FAILED on the next startup, so a hard stop
  // is recovered automatically.
  public async awaitRuns(): Promise<void> {
    await this.runDispatcher.awaitDetached();
  }
}

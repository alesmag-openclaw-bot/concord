import type { Run } from "../entities/run";
import type { AbortRun } from "../ports/in/abort-run";
import type { RunRepository } from "../ports/out/run-repository";
import type { RunAbortRegistry } from "../ports/out/run-abort-registry";
import type { RunDispatcher } from "./run-dispatcher";
import { RunNotAbortableError } from "../exceptions/errors";

const TERMINAL_STATES: ReadonlySet<string> = new Set(["SUCCEEDED", "FAILED", "ABORTED", "TIMED_OUT", "SUPERSEDED"]);

export class AbortRunInteractor implements AbortRun {
  public constructor(
    private readonly runRepository: RunRepository,
    private readonly abortRegistry: RunAbortRegistry,
    private readonly runDispatcher: RunDispatcher,
  ) {}

  public async abort(runId: string): Promise<Run<unknown>> {
    const run = await this.runRepository.getById(runId);
    if (TERMINAL_STATES.has(run.state)) {
      throw new RunNotAbortableError(runId, run.state);
    }
    // A parked run (WAIT_FOR_OFFPEAK, WAIT_FOR_QUOTA) has nothing executing
    // and no abort handle: the dispatcher ends it where it stands, through
    // the same completion path as a run that stopped executing.
    if (run.state === "WAIT_FOR_OFFPEAK" || run.state === "WAIT_FOR_QUOTA") {
      return this.runDispatcher.abortParked(run);
    }
    const handle = this.abortRegistry.lookup(runId);
    if (handle === null) {
      throw new RunNotAbortableError(runId, run.state);
    }
    handle.controller.abort();
    return handle.completion;
  }
}

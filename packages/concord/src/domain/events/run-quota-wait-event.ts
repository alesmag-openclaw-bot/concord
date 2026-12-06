export const CONCORD_RUN_QUOTA_PRODUCER_ID = "concord.run-quota";

export const RUN_QUOTA_WAIT = "run.quota_wait";

/** What a run parking for its model provider's exhausted quota announces:
 * the run, and until when it waits (see QuotaWait). */
export interface RunQuotaWaitPayload {
  readonly runId: string;
  readonly consumerId: string;
  readonly resumeAt: string;
  readonly resetAt: string | null;
  readonly since: string;
  readonly attempts: number;
  readonly providerId: string;
  readonly message: string;
}

/**
 * Domain-side emitter for the run-quota producer. The concrete
 * `InlineProducer` constructed in `MakeApp` satisfies this structurally.
 */
export interface RunQuotaWaitEventEmitter {
  emit(producerEventId: string, type: string, payload: unknown): Promise<void>;
}

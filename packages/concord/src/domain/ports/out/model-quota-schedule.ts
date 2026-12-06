/**
 * What the model provider said when it refused a request for quota, as the
 * OpenCode client read it off the errored turn.
 */
export interface ModelQuotaRefusal {
  /** The provider, as the consumer's model id names it before its slash. */
  readonly providerId: string;
  /** The provider's message, verbatim. */
  readonly message: string;
  /** The delay the provider stated for the next attempt, when it stated one. */
  readonly retryAfterMs: number | null;
}

/**
 * Reads when a provider that refused a request for quota will serve the
 * model again.
 *
 * OpenCode classifies the refusal the same way for every provider, but when
 * the quota returns each provider states in its own words, if it states it
 * at all. The schedule is what knows those words.
 */
export interface ModelQuotaSchedule {
  /** The earliest instant a new attempt is worth making, or null when the
   * provider said nothing from which one follows. */
  nextAttempt(refusal: ModelQuotaRefusal, now: Date): Date | null;
}

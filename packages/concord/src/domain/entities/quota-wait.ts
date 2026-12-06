/**
 * Why a run sits in WAIT_FOR_QUOTA, and until when.
 *
 * The model provider refused the run's request because its quota is
 * exhausted. Rather than fail the run, the engine parks it and makes the
 * next attempt at `resumeAt`: the instant the provider said its quota
 * resets, or a periodic retry when it said nothing from which one follows.
 *
 * The record is set when the run first parks and kept for the rest of the
 * run, so a run that parks again keeps the instant its wait began and the
 * wait bound measures the whole wait. Whether a run is parked right now is
 * its state, not this record: a run that resumed and finished still carries
 * it.
 */
export class QuotaWait {
  public constructor(
    /** The instant of the next attempt. */
    public readonly resumeAt: Date,
    /** The instant the provider said its quota resets, or null when it said
     * nothing from which one follows. */
    public readonly resetAt: Date | null,
    /** When the run first parked for quota. */
    public readonly since: Date,
    /** How many times the run has parked, this park included. */
    public readonly attempts: number,
    /** The provider whose quota is exhausted, as the consumer's model id
     * names it before its slash. */
    public readonly providerId: string,
    /** The provider's message, verbatim. */
    public readonly message: string,
  ) {}
}

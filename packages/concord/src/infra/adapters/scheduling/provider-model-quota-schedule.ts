import type {
  ModelQuotaRefusal,
  ModelQuotaSchedule,
} from "../../../domain/ports/out/model-quota-schedule";
import { UnexpectedStateError } from "../../../domain/exceptions/errors";
import { instantOfZonedWallClock, type ZonedWallClock } from "./zoned-wall-clock";

/**
 * How one provider says in its quota message when the quota resets.
 */
export interface QuotaResetGrammar {
  /** The providers whose quota messages follow this grammar, lowercase, as a
   * consumer's model id names the provider before its slash. */
  readonly providers: readonly string[];
  /** Matches the reset time the message states, capturing the date as
   * `YYYY-MM-DD` in its first group and the time as `HH:mm:ss` in its second. */
  readonly resetStatedAt: RegExp;
  /** The IANA zone the provider states that time in. Providers state it in
   * the zone of their own clock, which is by no means always UTC. */
  readonly timezone: string;
}

/**
 * The grammars of the providers whose quota messages are known. A provider
 * missing here, or one whose message states no reset time, is retried
 * periodically instead (see DEFAULT_QUOTA_RETRY_INTERVAL_MS in the runner).
 */
export const KNOWN_QUOTA_RESET_GRAMMARS: readonly QuotaResetGrammar[] = [
  {
    // "Usage limit reached for 5 hour. Your limit will reset at
    // 2026-12-06 06:14:06" — the time is the plan's own clock, Singapore
    // time (UTC+8), not UTC. All four ids are the same provider's plans
    // and API on the same backend.
    providers: ["zai-coding-plan", "zhipuai-coding-plan", "zai", "zhipuai"],
    resetStatedAt: /reset at (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/i,
    timezone: "Asia/Singapore",
  },
];

/**
 * Reads the reset time off a provider's quota message through the grammar of
 * that provider.
 */
export class ProviderModelQuotaSchedule implements ModelQuotaSchedule {
  public constructor(private readonly grammars: readonly QuotaResetGrammar[] = KNOWN_QUOTA_RESET_GRAMMARS) {
    for (const grammar of this.grammars) {
      assertTimeZoneKnown(grammar.timezone, grammar.providers);
    }
  }

  public nextAttempt(refusal: ModelQuotaRefusal, now: Date): Date | null {
    // A delay the provider stated outranks anything read off its words.
    if (refusal.retryAfterMs !== null && Number.isFinite(refusal.retryAfterMs) && refusal.retryAfterMs >= 0) {
      return new Date(now.getTime() + refusal.retryAfterMs);
    }
    const providerId = refusal.providerId.toLowerCase();
    const grammar = this.grammars.find((candidate) => candidate.providers.includes(providerId));
    if (grammar === undefined) {
      return null;
    }
    const stated = grammar.resetStatedAt.exec(refusal.message);
    if (stated === null) {
      return null;
    }
    const wall = parseStatedWallClock(stated[1], stated[2]);
    if (wall === null) {
      return null;
    }
    const resetAt = instantOfZonedWallClock(wall, grammar.timezone);
    // A reset time already past says nothing about when the quota returns.
    if (resetAt.getTime() <= now.getTime()) {
      return null;
    }
    return resetAt;
  }
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_PATTERN = /^(\d{2}):(\d{2}):(\d{2})$/;

// The wall-clock time the grammar captured, or null when what it captured
// is not a real time: an impossible date would otherwise roll over into the
// next month or year and name an instant the provider never stated.
function parseStatedWallClock(date: string, time: string): ZonedWallClock | null {
  const dateParts = DATE_PATTERN.exec(date);
  const timeParts = TIME_PATTERN.exec(time);
  if (dateParts === null || timeParts === null) {
    return null;
  }
  const wall: ZonedWallClock = {
    year: Number(dateParts[1]),
    month: Number(dateParts[2]),
    day: Number(dateParts[3]),
    hour: Number(timeParts[1]),
    minute: Number(timeParts[2]),
    second: Number(timeParts[3]),
  };
  if (!isRealWallClock(wall)) {
    return null;
  }
  return wall;
}

function isRealWallClock(wall: ZonedWallClock): boolean {
  if (wall.month < 1 || wall.month > 12 || wall.hour > 23 || wall.minute > 59 || wall.second > 59) {
    return false;
  }
  const dayOfMonth = new Date(Date.UTC(wall.year, wall.month - 1, wall.day));
  return (
    wall.day >= 1 &&
    dayOfMonth.getUTCFullYear() === wall.year &&
    dayOfMonth.getUTCMonth() === wall.month - 1 &&
    dayOfMonth.getUTCDate() === wall.day
  );
}

// A zone Intl does not know makes every conversion throw, so it is refused
// where the grammar is written rather than where a run is first parked.
function assertTimeZoneKnown(timezone: string, providers: readonly string[]): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions();
  } catch {
    throw new UnexpectedStateError(
      `unknown time zone "${timezone}" in the quota reset grammar of ${providers.join(", ")}`,
    );
  }
}

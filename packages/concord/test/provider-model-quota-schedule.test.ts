import { describe, it, expect } from "vitest";

import { UnexpectedStateError } from "../src/domain/exceptions/errors";
import type { ModelQuotaRefusal } from "../src/domain/ports/out/model-quota-schedule";
import {
  KNOWN_QUOTA_RESET_GRAMMARS,
  ProviderModelQuotaSchedule,
  type QuotaResetGrammar,
} from "../src/infra/adapters/scheduling/provider-model-quota-schedule";
import { instantOfZonedWallClock } from "../src/infra/adapters/scheduling/zoned-wall-clock";

const NOW = new Date("2026-12-05T20:18:11.960Z");
const ZAI_MESSAGE = "Usage limit reached for 5 hour. Your limit will reset at 2026-12-06 06:14:06";

function refusal(overrides: Partial<ModelQuotaRefusal> = {}): ModelQuotaRefusal {
  return { providerId: "zai-coding-plan", message: ZAI_MESSAGE, retryAfterMs: null, ...overrides };
}

describe("ProviderModelQuotaSchedule", () => {
  const schedule = new ProviderModelQuotaSchedule();

  it("reads the reset the Z.AI coding plan states, in the plan's own clock and not in UTC", () => {
    // 06:14:06 in Singapore (UTC+8) is 22:14:06 UTC the evening before. Read
    // as UTC it would be eight hours late.
    expect(schedule.nextAttempt(refusal(), NOW)).toEqual(new Date("2026-12-05T22:14:06.000Z"));
  });

  it("reads the same words from every id the provider is known under", () => {
    for (const providerId of ["zai-coding-plan", "zhipuai-coding-plan", "zai", "zhipuai", "ZAI-Coding-Plan"]) {
      expect(schedule.nextAttempt(refusal({ providerId }), NOW)).toEqual(new Date("2026-12-05T22:14:06.000Z"));
    }
  });

  it("returns null for a provider with no grammar, whatever its message says", () => {
    expect(schedule.nextAttempt(refusal({ providerId: "anthropic" }), NOW)).toBeNull();
    expect(schedule.nextAttempt(refusal({ providerId: "" }), NOW)).toBeNull();
  });

  it("returns null when the provider states no reset time", () => {
    const message = "You exceeded your current quota, please check your plan and billing details.";
    expect(schedule.nextAttempt(refusal({ message }), NOW)).toBeNull();
  });

  it("returns null when what the provider states is not a real time", () => {
    const message = "Usage limit reached. Your limit will reset at 2026-13-40 25:61:61";
    expect(schedule.nextAttempt(refusal({ message }), NOW)).toBeNull();
    const impossibleDay = "Usage limit reached. Your limit will reset at 2026-02-30 06:14:06";
    expect(schedule.nextAttempt(refusal({ message: impossibleDay }), NOW)).toBeNull();
  });

  it("returns null when the stated reset has already passed", () => {
    const later = new Date("2026-12-05T22:20:00.000Z");
    expect(schedule.nextAttempt(refusal(), later)).toBeNull();
  });

  it("prefers a delay the provider stated over anything read off its words", () => {
    expect(schedule.nextAttempt(refusal({ providerId: "openai", retryAfterMs: 90_000 }), NOW)).toEqual(
      new Date(NOW.getTime() + 90_000),
    );
  });

  it("ignores a delay that is not a usable one and reads the words instead", () => {
    expect(schedule.nextAttempt(refusal({ retryAfterMs: -1 }), NOW)).toEqual(new Date("2026-12-05T22:14:06.000Z"));
    expect(schedule.nextAttempt(refusal({ retryAfterMs: Number.NaN }), NOW)).toEqual(new Date("2026-12-05T22:14:06.000Z"));
  });

  it("reads a provider's reset through a grammar given to it", () => {
    const grammar: QuotaResetGrammar = {
      providers: ["example"],
      resetStatedAt: /quota returns (\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/,
      timezone: "America/New_York",
    };
    const custom = new ProviderModelQuotaSchedule([grammar]);
    expect(
      custom.nextAttempt(refusal({ providerId: "example", message: "quota returns 2026-12-06T01:14:06" }), NOW),
    ).toEqual(new Date("2026-12-06T06:14:06.000Z"));
  });

  it("refuses a grammar whose time zone is not one Intl knows", () => {
    const grammar: QuotaResetGrammar = {
      providers: ["example"],
      resetStatedAt: /reset at (.+)/,
      timezone: "Mars/Olympus_Mons",
    };
    expect(() => new ProviderModelQuotaSchedule([grammar])).toThrow(UnexpectedStateError);
    expect(() => new ProviderModelQuotaSchedule([grammar])).toThrow(/Mars\/Olympus_Mons/);
  });

  it("knows a valid zone for every grammar it ships with", () => {
    for (const grammar of KNOWN_QUOTA_RESET_GRAMMARS) {
      expect(() => new ProviderModelQuotaSchedule([grammar])).not.toThrow();
    }
  });
});

describe("instantOfZonedWallClock", () => {
  const noon = { year: 2026, month: 12, day: 1, hour: 12, minute: 0, second: 0 };

  it("converts a wall-clock time in a zone with a fixed offset", () => {
    expect(instantOfZonedWallClock(noon, "Asia/Singapore")).toEqual(new Date("2026-12-01T04:00:00.000Z"));
    expect(instantOfZonedWallClock(noon, "Asia/Shanghai")).toEqual(new Date("2026-12-01T04:00:00.000Z"));
    expect(instantOfZonedWallClock(noon, "Asia/Kolkata")).toEqual(new Date("2026-12-01T06:30:00.000Z"));
    expect(instantOfZonedWallClock(noon, "UTC")).toEqual(new Date("2026-12-01T12:00:00.000Z"));
  });

  it("follows a zone across its daylight saving time", () => {
    const summer = { year: 2026, month: 6, day: 1, hour: 12, minute: 0, second: 0 };
    // Berlin is UTC+2 in summer and UTC+1 in winter.
    expect(instantOfZonedWallClock(summer, "Europe/Berlin")).toEqual(new Date("2026-06-01T10:00:00.000Z"));
    expect(instantOfZonedWallClock(noon, "Europe/Berlin")).toEqual(new Date("2026-12-01T11:00:00.000Z"));
    // New York is UTC-4 in summer and UTC-5 in winter.
    expect(instantOfZonedWallClock(summer, "America/New_York")).toEqual(new Date("2026-06-01T16:00:00.000Z"));
    expect(instantOfZonedWallClock(noon, "America/New_York")).toEqual(new Date("2026-12-01T17:00:00.000Z"));
  });

  it("keeps the seconds it is given", () => {
    expect(instantOfZonedWallClock({ ...noon, second: 59 }, "UTC")).toEqual(new Date("2026-12-01T12:00:59.000Z"));
  });

  it("rejects a time zone it does not know instead of guessing one", () => {
    expect(() => instantOfZonedWallClock(noon, "Mars/Olympus_Mons")).toThrow(RangeError);
  });
});

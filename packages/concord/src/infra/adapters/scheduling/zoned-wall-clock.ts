// A time as a clock on the wall shows it in one time zone: what a provider
// states its quota resets at, as opposed to the instant that time names.
export interface ZonedWallClock {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const MS_PER_MINUTE = 60_000;

/**
 * The instant a wall-clock time names in a time zone.
 *
 * A zone's offset from UTC is not a constant — a zone on daylight saving
 * time changes it twice a year — so the offset is read twice: first at the
 * instant the time would name if the offset at a first guess applied, then
 * again at the corrected instant. The second reading is exact wherever the
 * offset did not change in between, which is every ordinary time. What
 * remains is a moment inside a transition, where the wall-clock time occurs
 * twice or not at all; the first reading is returned for it.
 */
export function instantOfZonedWallClock(wall: ZonedWallClock, timezone: string): Date {
  const guessUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second, 0);
  const offsetFirst = offsetMinutesAt(guessUtc, timezone);
  const correctedFirst = guessUtc - offsetFirst * MS_PER_MINUTE;
  const offsetSecond = offsetMinutesAt(correctedFirst, timezone);
  return new Date(correctedFirst + (offsetSecond - offsetFirst) * MS_PER_MINUTE);
}

/** The zone's offset from UTC, in minutes, at an instant. */
export function offsetMinutesAt(instantMs: number, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    timeZoneName: "shortOffset",
  });
  const parts = formatter.formatToParts(new Date(instantMs));
  const offsetPart = parts.find((part) => part.type === "timeZoneName")?.value ?? "GMT";
  return parseOffset(offsetPart);
}

function parseOffset(value: string): number {
  const match = /^(?:GMT|UTC)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(value);
  if (match === null) {
    return 0;
  }
  const sign = match[1] === "+" ? 1 : -1;
  const hours = Number(match[2]);
  const minutes = match[3] !== undefined ? Number(match[3]) : 0;
  return sign * (hours * 60 + minutes);
}

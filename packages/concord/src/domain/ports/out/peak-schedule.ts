import type { PeakHours } from "../../peak-hours";

export interface PeakSchedule {
  isPeakAt(peakHours: PeakHours | null, now: Date): boolean;
  nextOffPeakBoundary(peakHours: PeakHours | null, now: Date): Date | null;
  /** The next instant the system passes from off-peak into peak: the next
   * occurrence of the window's start, or null without an effective window. */
  nextPeakBoundary(peakHours: PeakHours | null, now: Date): Date | null;
}

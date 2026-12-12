import { describe, expect, it } from "vitest";

import {
  clockText,
  countdownText,
  durationText,
  readIsDue,
  resetParts,
  resetText,
  shortHash,
  timeText,
} from "./format";

describe("format", () => {
  it("writes the time a period ends with its time zone", () => {
    expect(timeText(Date.UTC(2026, 11, 13), "UTC")).toBe("13 Dec 2026, 00:00 UTC");
    expect(clockText(Date.UTC(2026, 11, 12, 15, 4, 9), "UTC")).toBe("15:04:09");
  });

  it("counts down to the end of a period", () => {
    expect(countdownText(6 * 3_600_000 + 55 * 60_000 + 36_400)).toBe("6 h 55 min 36 s");
    expect(countdownText(65_000)).toBe("01 min 05 s");
    expect(countdownText(2 * 86_400_000 + 3_600_000)).toBe("2 d 1 h 00 min 00 s");
    expect(countdownText(-5_000)).toBe("00 min 00 s");
  });

  it("names payroll durations in whole units", () => {
    expect(durationText(600_000)).toBe("10 minutes");
    expect(durationText(86_400_000)).toBe("1 day");
    expect(durationText(31 * 86_400_000)).toBe("31 days");
    expect(durationText(3_600_000)).toBe("1 hour");
    expect(durationText(1_500)).toBe("1500 ms");
  });

  it("shortens a hash and keeps a short one whole", () => {
    expect(shortHash("bdd9ed7181ad0a8e8c36c2ba1df5737f30f7a14460b61da09125a5d7")).toBe("bdd9ed71…9125a5d7");
    expect(shortHash("abc")).toBe("abc");
  });

  it("says a new period has started once the countdown is over, in the summary as in the panel", () => {
    const end = Date.UTC(2026, 11, 13);
    expect(resetParts(end, end - 65_000)).toEqual({ lead: "Resets in", clock: "01 min 05 s" });
    expect(resetParts(end, end)).toEqual({ lead: "A new period has started; the next read shows it." });
    expect(resetParts(end, end + 5_000)).toEqual({ lead: "A new period has started; the next read shows it." });
    expect(resetText(end, end - 65_000)).toBe("Resets in 01 min 05 s");
    expect(resetText(end, end)).toBe("A new period has started; the next read shows it.");
  });

  it("reads again on return to the page only once the last read is 20 seconds old", () => {
    expect(readIsDue(undefined, 1_000)).toBe(true);
    expect(readIsDue(1_000, 20_999)).toBe(false);
    expect(readIsDue(1_000, 21_000)).toBe(true);
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { addDays, fmtClock, fmtMinuteOfDay, tzOffsetMinutes, weekdayOf, zonedParts, zonedTimeToUtc } from "../src/timezone.js";

const NY = "America/New_York";
const IN = "Asia/Kolkata";

test("zonedParts in UTC, New York and Kolkata", () => {
  const at = new Date("2026-12-02T03:30:00Z"); // Wednesday in UTC
  assert.deepEqual(zonedParts(at, "UTC"), {
    year: 2026, month: 12, day: 2, hour: 3, minute: 30, weekday: 3, date: "2026-12-02", minuteOfDay: 210,
  });
  const ny = zonedParts(at, NY); // 22:30 Tuesday EST
  assert.equal(ny.date, "2026-12-01");
  assert.equal(ny.weekday, 2);
  assert.equal(ny.hour, 22);
  assert.equal(ny.minuteOfDay, 22 * 60 + 30);
  const ind = zonedParts(at, IN); // 09:00 IST
  assert.equal(ind.date, "2026-12-02");
  assert.equal(ind.hour, 9);
  assert.equal(ind.minute, 0);
});

test("zonedParts reports hour 0 at local midnight (not 24)", () => {
  const p = zonedParts(new Date("2026-12-02T05:00:00Z"), NY);
  assert.equal(p.hour, 0);
  assert.equal(p.date, "2026-12-02");
  assert.equal(p.minuteOfDay, 0);
});

test("tzOffsetMinutes handles half-hour zones and DST", () => {
  assert.equal(tzOffsetMinutes(new Date("2026-12-02T12:00:00Z"), "UTC"), 0);
  assert.equal(tzOffsetMinutes(new Date("2026-12-02T12:00:00Z"), IN), 330);
  assert.equal(tzOffsetMinutes(new Date("2026-12-02T12:00:00Z"), NY), -300);
  assert.equal(tzOffsetMinutes(new Date("2026-07-01T12:00:00Z"), NY), -240);
  // Spring forward 2026-03-08 07:00Z (02:00 EST -> 03:00 EDT)
  assert.equal(tzOffsetMinutes(new Date("2026-03-08T06:59:00Z"), NY), -300);
  assert.equal(tzOffsetMinutes(new Date("2026-03-08T07:00:00Z"), NY), -240);
  // Fall back 2026-11-01 06:00Z (02:00 EDT -> 01:00 EST)
  assert.equal(tzOffsetMinutes(new Date("2026-11-01T05:59:00Z"), NY), -240);
  assert.equal(tzOffsetMinutes(new Date("2026-11-01T06:00:00Z"), NY), -300);
  // Sub-minute seconds do not skew the result
  assert.equal(tzOffsetMinutes(new Date("2026-12-02T12:00:59.999Z"), IN), 330);
});

test("zonedTimeToUtc converts local wall-clock time to an instant", () => {
  assert.equal(zonedTimeToUtc("2026-12-02", 9 * 60, "UTC").toISOString(), "2026-12-02T09:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-12-02", 6 * 60, IN).toISOString(), "2026-12-02T00:30:00.000Z");
  assert.equal(zonedTimeToUtc("2026-12-02", 2 * 60, IN).toISOString(), "2026-12-01T20:30:00.000Z"); // previous UTC day
  assert.equal(zonedTimeToUtc("2026-12-02", 6 * 60, NY).toISOString(), "2026-12-02T11:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-07-01", 6 * 60, NY).toISOString(), "2026-07-01T10:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-12-02", 23 * 60 + 45, NY).toISOString(), "2026-12-03T04:45:00.000Z");
});

test("zonedTimeToUtc on New York DST transition days", () => {
  // Spring forward: 06:00 on 2026-03-08 is EDT already
  assert.equal(zonedTimeToUtc("2026-03-08", 6 * 60, NY).toISOString(), "2026-03-08T10:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-03-08", 1 * 60, NY).toISOString(), "2026-03-08T06:00:00.000Z"); // still EST
  // Fall back: 06:00 on 2026-11-01 is EST
  assert.equal(zonedTimeToUtc("2026-11-01", 6 * 60, NY).toISOString(), "2026-11-01T11:00:00.000Z");
  assert.equal(zonedTimeToUtc("2026-11-01", 0, NY).toISOString(), "2026-11-01T04:00:00.000Z"); // still EDT
  // Ambiguous 01:30 resolves to one of the two real instants
  const amb = zonedTimeToUtc("2026-11-01", 90, NY).toISOString();
  assert.ok(["2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z"].includes(amb), amb);
  assert.equal(fmtClock(amb, NY), "01:30");
});

test("zonedTimeToUtc round-trips through zonedParts every 15 minutes on DST days", () => {
  for (const date of ["2026-03-08", "2026-11-01", "2026-12-02"]) {
    for (let m = 0; m < 1440; m += 15) {
      if (date === "2026-03-08" && m >= 120 && m < 180) continue; // 02:xx does not exist
      const p = zonedParts(zonedTimeToUtc(date, m, NY), NY);
      assert.equal(p.date, date, `${date} ${fmtMinuteOfDay(m)}`);
      assert.equal(p.minuteOfDay, m, `${date} ${fmtMinuteOfDay(m)}`);
    }
  }
});

test("fmtClock formats wall-clock time in the zone", () => {
  assert.equal(fmtClock("2026-12-02T18:05:00Z", "UTC"), "18:05");
  assert.equal(fmtClock("2026-12-02T18:05:00Z", NY), "13:05");
  assert.equal(fmtClock(new Date("2026-12-02T18:05:00Z"), IN), "23:35");
  assert.equal(fmtClock("2026-12-02T18:30:00Z", IN), "00:00");
});

test("addDays crosses month, year and leap-day boundaries", () => {
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-12-02", -30), "2026-11-02");
  assert.equal(addDays("2026-11-01", 1), "2026-11-02"); // DST day is still one calendar day
  assert.equal(addDays("2026-12-02", 0), "2026-12-02");
});

test("weekdayOf", () => {
  assert.equal(weekdayOf("2026-12-02"), 3); // Wednesday
  assert.equal(weekdayOf("2026-12-05"), 6); // Saturday
  assert.equal(weekdayOf("2026-12-06"), 0); // Sunday
  assert.equal(weekdayOf("2026-03-08"), 0);
});

test("fmtMinuteOfDay wraps around midnight", () => {
  assert.equal(fmtMinuteOfDay(360), "06:00");
  assert.equal(fmtMinuteOfDay(-60), "23:00");
  assert.equal(fmtMinuteOfDay(1440 + 75), "01:15");
});

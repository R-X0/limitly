import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import type { Settings } from "../src/settings.js";
import { SLOT_GRACE_MINUTES, decideSlot, dueSlot, planWindows, slotsForDate, upcomingSlots } from "../src/planner.js";

function settings(over: { timezone?: string; workday?: Partial<Settings["workday"]>; autopilot?: Partial<Settings["autopilot"]> } = {}): Settings {
  const s = structuredClone(DEFAULT_SETTINGS);
  s.timezone = over.timezone ?? "UTC";
  s.workday = { ...s.workday, ...over.workday };
  s.autopilot = { ...s.autopilot, mode: "autopilot", ...over.autopilot };
  return s;
}

const NONE = new Set<string>();

test("planWindows: 9-18 workday with auto lead gives 3 windows at 06:00, 11:00, 16:00", () => {
  const plan = planWindows({ startHour: 9, endHour: 18, days: [1, 2, 3, 4, 5] });
  assert.equal(plan.leadMinutes, 180);
  assert.deepEqual(plan.windows.map((w) => w.start), [360, 660, 960]);
  assert.deepEqual(plan.windows.map((w) => w.end), [660, 960, 1260]);
  assert.deepEqual(plan.windows.map((w) => w.workMinutes), [120, 300, 120]);
  assert.equal(plan.windowsInWorkday, 3);
  assert.equal(plan.baselineWindows, 2);
  assert.equal(plan.capacityGain, 0.5);
});

test("planWindows honors a fixed leadMinutes", () => {
  const plan = planWindows({ startHour: 9, endHour: 18, days: [1] }, 60);
  assert.equal(plan.leadMinutes, 60);
  assert.deepEqual(plan.windows.map((w) => w.start), [480, 780]);
  assert.equal(plan.windowsInWorkday, 2);
  assert.equal(plan.capacityGain, 0);

  const zero = planWindows({ startHour: 9, endHour: 18, days: [1] }, 0);
  assert.deepEqual(zero.windows.map((w) => w.start), [540, 840]);
});

test("planWindows never plans a start before local midnight", () => {
  const auto = planWindows({ startHour: 2, endHour: 12, days: [1] });
  assert.ok(auto.windows[0].start >= 0, `start ${auto.windows[0].start}`);
  assert.ok(auto.leadMinutes <= 120);

  const fixed = planWindows({ startHour: 1, endHour: 10, days: [1] }, 240);
  assert.equal(fixed.leadMinutes, 60);
  assert.equal(fixed.windows[0].start, 0);

  const midnight = planWindows({ startHour: 0, endHour: 24, days: [1] });
  assert.equal(midnight.leadMinutes, 0);
  assert.equal(midnight.windows[0].start, 0);
});

test("planWindows auto plans keep every window useful", () => {
  for (let start = 0; start <= 20; start++) {
    for (let end = start + 1; end <= 24; end++) {
      const plan = planWindows({ startHour: start, endHour: end, days: [1] });
      assert.ok(plan.windows.length >= plan.baselineWindows, `${start}-${end}`);
      assert.ok(plan.windows.every((w) => w.start >= 0), `${start}-${end}`);
      assert.ok(plan.capacityGain >= 0, `${start}-${end}`);
    }
  }
});

test("slotsForDate: autopilot respects workday days; fixed fires every day; off never", () => {
  const s = settings();
  assert.deepEqual(slotsForDate(s, "2026-12-02"), [360, 660, 960]); // Wednesday
  assert.deepEqual(slotsForDate(s, "2026-12-05"), []); // Saturday
  assert.deepEqual(slotsForDate(settings({ autopilot: { keepChain: false } }), "2026-12-02"), [360]);
  assert.deepEqual(slotsForDate(settings({ autopilot: { mode: "fixed", fixedHour: 7 } }), "2026-12-05"), [420]);
  assert.deepEqual(slotsForDate(settings({ autopilot: { mode: "off" } }), "2026-12-02"), []);
});

test("dueSlot fires within the grace window after a planned start (UTC)", () => {
  const s = settings();
  assert.equal(dueSlot(s, new Date("2026-12-02T05:59:00Z"), NONE), null);
  const due = dueSlot(s, new Date("2026-12-02T06:00:00Z"), NONE);
  assert.deepEqual(due, { key: "2026-12-02@06:00", index: 0, scheduledFor: "2026-12-02T06:00:00.000Z" });
  const late = dueSlot(s, new Date(Date.parse("2026-12-02T06:00:00Z") + (SLOT_GRACE_MINUTES * 60 - 1) * 1000), NONE);
  assert.equal(late?.key, "2026-12-02@06:00");
  assert.equal(dueSlot(s, new Date("2026-12-02T06:15:00Z"), NONE), null);
  assert.equal(dueSlot(s, new Date("2026-12-02T11:05:00Z"), NONE)?.index, 1);
  assert.equal(dueSlot(s, new Date("2026-12-02T16:10:00Z"), NONE)?.key, "2026-12-02@16:00");
});

test("dueSlot uses the account timezone (Kolkata +5:30)", () => {
  const s = settings({ timezone: "Asia/Kolkata" });
  // 06:00 IST Wednesday = 00:30Z
  const due = dueSlot(s, new Date("2026-12-02T00:35:00Z"), NONE);
  assert.deepEqual(due, { key: "2026-12-02@06:00", index: 0, scheduledFor: "2026-12-02T00:30:00.000Z" });
  // 06:00Z is 11:30 IST: nothing planned then
  assert.equal(dueSlot(s, new Date("2026-12-02T06:00:00Z"), NONE), null);
});

test("dueSlot uses the account timezone (New York, including DST days)", () => {
  const s = settings({ timezone: "America/New_York", workday: { days: [0, 1, 2, 3, 4, 5, 6] } });
  assert.equal(dueSlot(s, new Date("2026-12-02T11:00:00Z"), NONE)?.scheduledFor, "2026-12-02T11:00:00.000Z");
  // Spring forward day (Sunday): 06:00 EDT = 10:00Z
  assert.deepEqual(dueSlot(s, new Date("2026-03-08T10:05:00Z"), NONE), {
    key: "2026-03-08@06:00", index: 0, scheduledFor: "2026-03-08T10:00:00.000Z",
  });
  assert.equal(dueSlot(s, new Date("2026-03-08T11:05:00Z"), NONE), null);
  // Fall back day: 06:00 EST = 11:00Z
  assert.equal(dueSlot(s, new Date("2026-11-01T11:00:00Z"), NONE)?.scheduledFor, "2026-11-01T11:00:00.000Z");
  assert.equal(dueSlot(s, new Date("2026-11-01T10:05:00Z"), NONE), null);
});

test("dueSlot respects workday days in local time", () => {
  // Saturday 06:00 in New York; Friday 23:00Z is not Saturday locally
  const s = settings({ timezone: "America/New_York" });
  assert.equal(dueSlot(s, new Date("2026-12-05T11:00:00Z"), NONE), null); // Saturday
  assert.equal(dueSlot(s, new Date("2026-12-04T11:00:00Z"), NONE)?.key, "2026-12-04@06:00"); // Friday
});

test("dueSlot skips keys that already fired", () => {
  const s = settings();
  const now = new Date("2026-12-02T06:03:00Z");
  assert.equal(dueSlot(s, now, new Set(["2026-12-02@06:00"])), null);
  assert.equal(dueSlot(s, now, new Set(["2026-12-01@06:00"]))?.key, "2026-12-02@06:00");
});

test("dueSlot in fixed mode fires every day at fixedHour", () => {
  const s = settings({ timezone: "Asia/Kolkata", autopilot: { mode: "fixed", fixedHour: 8 } });
  // Saturday and Sunday too; 08:00 IST = 02:30Z
  for (const date of ["2026-12-05", "2026-12-06", "2026-12-07"]) {
    const due = dueSlot(s, new Date(`${date}T02:30:00Z`), NONE);
    assert.deepEqual(due, { key: `${date}@08:00`, index: 0, scheduledFor: `${date}T02:30:00.000Z` });
  }
  assert.equal(dueSlot(s, new Date("2026-12-05T08:00:00Z"), NONE), null);
});

test("dueSlot with keepChain=false fires only the first window", () => {
  const s = settings({ autopilot: { keepChain: false } });
  assert.equal(dueSlot(s, new Date("2026-12-02T06:00:00Z"), NONE)?.key, "2026-12-02@06:00");
  assert.equal(dueSlot(s, new Date("2026-12-02T11:00:00Z"), NONE), null);
  assert.equal(dueSlot(s, new Date("2026-12-02T16:00:00Z"), NONE), null);
});

test("dueSlot is null when autopilot is off", () => {
  assert.equal(dueSlot(settings({ autopilot: { mode: "off" } }), new Date("2026-12-02T06:00:00Z"), NONE), null);
});

test("upcomingSlots lists future starts soonest first, skipping non-workdays", () => {
  const s = settings();
  const up = upcomingSlots(s, new Date("2026-12-04T12:00:00Z"), 4); // Friday noon UTC
  assert.deepEqual(up.map((x) => x.key), ["2026-12-04@16:00", "2026-12-07@06:00", "2026-12-07@11:00", "2026-12-07@16:00"]);
  assert.deepEqual(up.map((x) => x.index), [2, 0, 1, 2]);
  assert.equal(up[1].scheduledFor, "2026-12-07T06:00:00.000Z");
  // a start exactly at now is not "upcoming"
  assert.equal(upcomingSlots(s, new Date("2026-12-04T16:00:00Z"), 1)[0].key, "2026-12-07@06:00");
  assert.deepEqual(upcomingSlots(settings({ autopilot: { mode: "off" } }), new Date("2026-12-04T12:00:00Z")), []);
});

test("upcomingSlots in a non-UTC timezone", () => {
  const s = settings({ timezone: "Asia/Kolkata", autopilot: { mode: "fixed", fixedHour: 8 } });
  const up = upcomingSlots(s, new Date("2026-12-02T03:00:00Z"), 2); // 08:30 IST, today's slot passed
  assert.deepEqual(up.map((x) => x.scheduledFor), ["2026-12-03T02:30:00.000Z", "2026-12-04T02:30:00.000Z"]);
});

test("decideSlot skips only when an active window resets more than 2 minutes after now", () => {
  const now = new Date("2026-12-02T06:00:00Z");
  assert.deepEqual(decideSlot(null, now), { action: "fire" });
  assert.equal(decideSlot("2026-12-02T08:00:00Z", now).action, "skip");
  assert.equal(decideSlot("2026-12-02T06:02:01Z", now).action, "skip");
  assert.equal(decideSlot("2026-12-02T06:02:00Z", now).action, "fire"); // exactly 2 minutes
  assert.equal(decideSlot("2026-12-02T06:01:00Z", now).action, "fire");
  assert.equal(decideSlot("2026-12-02T05:00:00Z", now).action, "fire"); // already reset
  assert.equal(decideSlot("garbage", now).action, "fire");
  const skip = decideSlot("2026-12-02T08:00:00Z", now);
  assert.ok(skip.action === "skip" && skip.reason.length > 0);
});

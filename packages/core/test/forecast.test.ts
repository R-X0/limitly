import { test } from "node:test";
import assert from "node:assert/strict";
import { forecastQuota } from "../src/forecast.js";

const minute = 60_000;

test("forecasts a cap from recent readings within the same reset window", () => {
  const resetsAt = 120 * minute;
  assert.deepEqual(forecastQuota([
    { observedAt: 60 * minute, resetsAt, utilizationPct: 80 },
    { observedAt: 0, resetsAt: 30 * minute, utilizationPct: 99 },
    { observedAt: 40 * minute, resetsAt, utilizationPct: 60 },
  ], 60 * minute), {
    confidence: "low",
    utilizationPct: 80,
    resetsAt,
    percentagePointsPerHour: 60,
    projectedCapAt: 80 * minute,
  });
});

test("omits a projected cap at or after the reset", () => {
  const resetsAt = 80 * minute;
  const forecast = forecastQuota([
    { observedAt: 60 * minute, resetsAt, utilizationPct: 80 },
    { observedAt: 40 * minute, resetsAt, utilizationPct: 60 },
  ], 60 * minute);
  assert.equal(forecast?.projectedCapAt, null);
});

test("discards stale readings and does not extrapolate across corrections", () => {
  const resetsAt = 120 * minute;
  const readings = [
    { observedAt: 60 * minute, resetsAt, utilizationPct: 50 },
    { observedAt: 40 * minute, resetsAt, utilizationPct: 80 },
    { observedAt: 20 * minute, resetsAt, utilizationPct: 30 },
  ];
  assert.equal(forecastQuota(readings, 100 * minute), null);
  assert.equal(forecastQuota(readings, 60 * minute)?.percentagePointsPerHour, null);
});

test("confidence increases with the number and span of readings", () => {
  const resetsAt = 120 * minute;
  const readings = Array.from({ length: 6 }, (_, i) => ({
    observedAt: (10 + i * 10) * minute, resetsAt, utilizationPct: 20 + i * 10,
  }));
  assert.equal(forecastQuota(readings, 60 * minute)?.confidence, "high");
  assert.equal(forecastQuota(readings.slice(3), 60 * minute)?.confidence, "medium");
});

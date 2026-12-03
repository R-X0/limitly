/** A quota reading expressed in percentage points for a single reset window. */
export interface QuotaReading {
  observedAt: number;
  resetsAt: number;
  utilizationPct: number;
}

export interface QuotaForecast {
  confidence: "low" | "medium" | "high";
  utilizationPct: number;
  resetsAt: number;
  percentagePointsPerHour: number | null;
  /** Timestamp of the projected cap, if it would arrive before the next reset. */
  projectedCapAt: number | null;
}

const HOUR = 3_600_000;
const MIN_SAMPLE_SPAN = 10 * 60_000;
const MAX_SAMPLE_AGE = 30 * 60_000;

export function forecastQuota(readings: readonly QuotaReading[], now: number): QuotaForecast | null {
  const sorted = readings.filter(({ observedAt, resetsAt, utilizationPct }) =>
    Number.isFinite(observedAt) && observedAt <= now &&
    Number.isFinite(resetsAt) && resetsAt > observedAt &&
    Number.isFinite(utilizationPct) && utilizationPct >= 0 && utilizationPct <= 100
  ).sort((a, b) => b.observedAt - a.observedAt);

  const latest = sorted[0];
  if (!latest || latest.resetsAt <= now || now - latest.observedAt > MAX_SAMPLE_AGE) return null;

  const forecast: QuotaForecast = {
    confidence: "low",
    utilizationPct: latest.utilizationPct,
    resetsAt: latest.resetsAt,
    percentagePointsPerHour: null,
    projectedCapAt: latest.utilizationPct === 100 ? latest.observedAt : null,
  };

  let earliest = latest;
  let samples = 1;
  for (const reading of sorted.slice(1)) {
    if (reading.resetsAt !== latest.resetsAt || latest.observedAt - reading.observedAt > HOUR) break;
    if (reading.observedAt === earliest.observedAt) continue;
    // A downward correction breaks the trend. Use observations after it.
    if (reading.utilizationPct > earliest.utilizationPct) break;
    earliest = reading;
    samples++;
  }

  const elapsed = latest.observedAt - earliest.observedAt;
  if (elapsed < MIN_SAMPLE_SPAN) return forecast;

  if (samples >= 6 && elapsed >= 40 * 60_000) forecast.confidence = "high";
  else if (samples >= 3 && elapsed >= 20 * 60_000) forecast.confidence = "medium";

  const growth = latest.utilizationPct - earliest.utilizationPct;
  forecast.percentagePointsPerHour = growth * HOUR / elapsed;
  if (growth > 0 && latest.utilizationPct < 100) {
    const capAt = Math.ceil(latest.observedAt + (100 - latest.utilizationPct) * elapsed / growth);
    if (capAt < latest.resetsAt) forecast.projectedCapAt = capAt;
  }
  return forecast;
}

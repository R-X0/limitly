import type { Snapshot } from "./api.js";
import { fmtDuration, modelColor, modelLabel } from "./ui.js";

export async function downloadUsageCard(snapshot: Snapshot): Promise<void> {
  const now = Date.now();
  const fiveHourReset = Date.parse(snapshot.fiveHour?.resetsAt ?? "");
  const weeklyReset = Date.parse(snapshot.weekly.resetsAt ?? "");
  const active = fiveHourReset > now;
  const models = active ? snapshot.fiveHour?.perModel ?? [] : [];
  const modelTotals = new Map<string, number>();
  for (const { model, count } of models) {
    if (count > 0) {
      const label = modelLabel(model);
      modelTotals.set(label, (modelTotals.get(label) ?? 0) + count);
    }
  }
  const rows = [...modelTotals].sort((a, b) => b[1] - a[1]);
  const total = rows.reduce((sum, [, count]) => sum + count, 0);

  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 460 + Math.max(1, rows.length) * 44;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");

  ctx.fillStyle = "#122421";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#f1f7f3";
  ctx.font = "bold 54px system-ui";
  ctx.fillText("My Claude usage", 64, 99);
  ctx.font = "24px system-ui";
  ctx.fillStyle = "#a6c4b7";
  ctx.textAlign = "right";
  ctx.fillText("Limitly", 1136, 97);
  ctx.textAlign = "left";

  const metrics = [
    { label: "5-hour window", pct: active ? snapshot.fiveHour?.pct : snapshot.fiveHour ? 0 : null, reset: fiveHourReset },
    { label: "Weekly limit", pct: snapshot.weekly.pct, reset: weeklyReset },
  ];
  for (const [index, metric] of metrics.entries()) {
    const x = 64 + index * 556;
    ctx.fillStyle = "#a6c4b7";
    ctx.font = "24px system-ui";
    ctx.fillText(metric.label, x, 159);
    ctx.fillStyle = "#f1f7f3";
    ctx.font = "bold 54px system-ui";
    ctx.fillText(metric.pct == null ? "—" : `${Math.round(metric.pct * 100)}%`, x, 225);

    const cells = Math.round(Math.max(0, Math.min(1, metric.pct ?? 0)) * 20);
    for (let cell = 0; cell < 20; cell++) {
      ctx.fillStyle = cell < cells ? "#78d4a2" : "#28443c";
      ctx.beginPath();
      ctx.roundRect(x + cell * 25, 247, 20, 20, 4);
      ctx.fill();
    }
    ctx.fillStyle = "#a6c4b7";
    ctx.font = "22px system-ui";
    const countdown = metric.reset > now ? `Resets in ${fmtDuration(metric.reset - now, false)}`
      : Number.isFinite(metric.reset) ? "Reset time reached" : "Reset time unavailable";
    ctx.fillText(countdown, x, 310);
  }

  ctx.fillStyle = "#28443c";
  ctx.fillRect(64, 353, 1072, 2);
  ctx.fillStyle = "#f1f7f3";
  ctx.font = "bold 26px system-ui";
  ctx.fillText("Model breakdown · 5-hour window", 64, 405);
  ctx.font = "23px system-ui";
  if (!total) {
    ctx.fillStyle = "#a6c4b7";
    ctx.fillText("No model usage in this window", 64, 451);
  }
  for (const [index, [label, count]] of rows.entries()) {
    const y = 451 + index * 44;
    ctx.fillStyle = modelColor(label);
    ctx.fillRect(64, y - 16, 15, 15);
    ctx.fillStyle = "#f1f7f3";
    ctx.fillText(label, 94, y, 880);
    ctx.textAlign = "right";
    ctx.fillText(`${Math.round(count / total * 100)}%`, 1136, y);
    ctx.textAlign = "left";
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((result) => result ? resolve(result) : reject(new Error("PNG unavailable")), "image/png");
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "limitly-usage.png";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

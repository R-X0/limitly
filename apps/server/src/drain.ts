/**
 * Drain detector hook: runs after every usage reading is stored (scheduler
 * polls, manual refresh, local-agent ingest). Detection lives in
 * @claude-usage/core (detectDrain / analyzeDrainForAccount); this wrapper only
 * keeps a detector failure from ever breaking the poll that triggered it.
 */
import { analyzeDrainForAccount } from "@claude-usage/core";
import type { DrainEvent, Store } from "@claude-usage/core";

export async function runDrainAnalysis(store: Store, accountId: string, now: Date = new Date()): Promise<DrainEvent[]> {
  try {
    const events = await analyzeDrainForAccount(store, accountId, now);
    for (const e of events) console.log(`[drain] ${accountId}: ${e.kind} (${e.scope}) ${e.note}`);
    return events;
  } catch (err) {
    console.error(`[drain] ${accountId}:`, String(err));
    return [];
  }
}

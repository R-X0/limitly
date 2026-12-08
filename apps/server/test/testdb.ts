/**
 * Test helper: a throwaway embedded PostgreSQL per test file, plus a fresh
 * database per store so tests stay isolated (the SQLite-era equivalent of a
 * temp .db file per test).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import net from "node:net";

const USER = "limitly";
const PASSWORD = "limitly";

let pg: EmbeddedPostgres | null = null;
let rootUrl = "";

/** True when nothing on this machine is listening on 127.0.0.1:port. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

/** Boot one embedded PostgreSQL for this test file. Returns the server root URL. */
export async function startPostgres(): Promise<string> {
  if (pg) return rootUrl;
  // Several test files run in parallel, each with its own server: check the
  // port is free first (a losing postmaster keeps running without TCP) and
  // retry on a fresh port if start still fails.
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 5 && !pg; attempt++) {
    const port = 20000 + parseInt(randomBytes(2).toString("hex"), 16) % 20000;
    if (!(await portFree(port))) continue;
    const dir = mkdtempSync(path.join(tmpdir(), "cu-pg-"));
    const candidate = new EmbeddedPostgres({ databaseDir: dir, user: USER, password: PASSWORD, port, persistent: false });
    try {
      await candidate.initialise();
      await candidate.start();
      // Verify the port really serves THIS instance (a losing postmaster keeps
      // running without TCP, so the winner of a race could be someone else's).
      const probe = new Client({ connectionString: `postgres://${USER}:${PASSWORD}@127.0.0.1:${port}/postgres` });
      await probe.connect();
      try {
        const dirRow = await probe.query<{ data_directory: string }>("SHOW data_directory");
        if (dirRow.rows[0]?.data_directory !== dir) continue; // wrong server won the port
      } finally {
        await probe.end();
      }
      pg = candidate;
      rootUrl = `postgres://${USER}:${PASSWORD}@127.0.0.1:${port}/postgres`;
      return rootUrl;
    } catch (err) {
      lastErr = err;
      await candidate.stop().catch(() => undefined);
    }
  }
  throw lastErr ?? new Error("could not start embedded postgres");
}

export async function stopPostgres(): Promise<void> {
  if (!pg) return;
  // Give just-ended client sockets a moment to finish closing: PG's fast
  // shutdown sends a FATAL packet to every backend, and one landing on a
  // half-closed socket surfaces as an uncaught connection error.
  await new Promise((r) => setTimeout(r, 150));
  await pg.stop();
  pg = null;
}

/** A connection string to a brand-new empty database on the test server. */
export async function newDatabaseUrl(): Promise<string> {
  if (!pg) throw new Error("call startPostgres() first");
  const name = `t_${randomBytes(6).toString("hex")}`;
  await pg.createDatabase(name);
  return `postgres://${USER}:${PASSWORD}@127.0.0.1:${portOf(rootUrl)}/${name}`;
}

function portOf(url: string): string {
  return new URL(url).port;
}

/** Run one SQL statement against a test database; returns the rows. */
export async function sql<T extends Record<string, unknown> = Record<string, unknown>>(
  url: string,
  query: string,
  params: unknown[] = []
): Promise<T[]> {
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(query, params as never[])).rows;
  } finally {
    await client.end();
  }
}

/**
 * A signed-in Limitly user for HTTP tests: creates the user and a login
 * session directly in the store and returns the `lm_user=...` cookie pair.
 */
export async function userCookie(
  store: {
    createUser(email: string, passwordHash: string): Promise<{ id: string } | null>;
    createUserSession(userId: string): Promise<string>;
  },
  email = `user-${randomBytes(4).toString("hex")}@test.io`
): Promise<string> {
  const user = await store.createUser(email, "scrypt$unused");
  if (!user) throw new Error(`test user ${email} already exists`);
  return `lm_user=${await store.createUserSession(user.id)}`;
}

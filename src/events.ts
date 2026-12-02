/** Append-only event log: the single source of truth for a run. */

import pg from "pg";

export interface RunEvent {
  runId: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  at: Date;
}

export function createPool(): pg.Pool {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  return new pg.Pool({ connectionString });
}

export async function createRun(pool: pg.Pool, goal: string): Promise<string> {
  const { rows } = await pool.query("insert into runs (goal) values ($1) returning id", [goal]);
  return rows[0].id;
}

/**
 * Append one event and return its seq.
 *
 * Locks the run row so concurrent writers to the same run get gapless,
 * strictly ordered sequence numbers.
 */
export async function append(
  pool: pg.Pool,
  runId: string,
  type: string,
  payload: Record<string, unknown> = {},
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const run = await client.query("select 1 from runs where id = $1 for update", [runId]);
    if (run.rowCount === 0) throw new Error(`no such run: ${runId}`);
    const { rows } = await client.query(
      `insert into events (run_id, seq, type, payload)
       select $1, coalesce(max(seq), 0) + 1, $2, $3 from events where run_id = $1
       returning seq`,
      [runId, type, JSON.stringify(payload)],
    );
    await client.query("commit");
    return Number(rows[0].seq);
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

export async function replay(pool: pg.Pool, runId: string): Promise<RunEvent[]> {
  const { rows } = await pool.query(
    "select run_id, seq, type, payload, at from events where run_id = $1 order by seq",
    [runId],
  );
  return rows.map((r) => ({
    runId: r.run_id,
    seq: Number(r.seq),
    type: r.type,
    payload: r.payload,
    at: r.at,
  }));
}

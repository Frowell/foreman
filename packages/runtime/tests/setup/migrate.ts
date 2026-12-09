/** Vitest global setup: bring the test database's schema up to date once per run. */

import { createPool } from "../../src/events.js";
import { migrate } from "../../src/migrate.js";

export default async function setup() {
  const pool = createPool();
  try {
    await migrate(pool);
  } finally {
    await pool.end();
  }
}

/** `npm run migrate`: apply pending migrations to DATABASE_URL. */

import { createPool } from "../events.js";
import { migrate } from "../migrate.js";

const pool = createPool();
try {
  const applied = await migrate(pool);
  console.log(applied.length ? `applied: ${applied.join(", ")}` : "schema is up to date");
} finally {
  await pool.end();
}

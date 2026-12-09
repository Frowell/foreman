import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import { createPool } from "../src/events.js";
import { loadMigrations, migrate } from "../src/migrate.js";

// Each test gets its own empty database and migrations folder.
const admin = createPool();
let dbName: string;
let pool: pg.Pool;
let dir: string;

beforeEach(async () => {
  dbName = `migrate_test_${randomUUID().replaceAll("-", "")}`;
  await admin.query(`create database ${dbName}`);
  const url = new URL(process.env.DATABASE_URL as string);
  url.pathname = `/${dbName}`;
  pool = new pg.Pool({ connectionString: url.toString() });
  dir = await mkdtemp(join(tmpdir(), "migrations-"));
});

afterEach(async () => {
  await pool.end();
  await admin.query(`drop database if exists ${dbName}`);
  await rm(dir, { recursive: true, force: true });
});

afterAll(() => admin.end());

const write = (file: string, sql: string) => writeFile(join(dir, file), sql);

async function tables(): Promise<string[]> {
  const { rows } = await pool.query(
    "select tablename from pg_tables where schemaname = 'public' order by tablename",
  );
  return rows.map((r) => r.tablename);
}

test("applies pending migrations in numeric order, then nothing", async () => {
  await write("010_second.sql", "create table b (a_id int references a (id));");
  await write("002_first.sql", "create table a (id int primary key);");

  expect(await migrate(pool, dir)).toEqual(["2_first", "10_second"]);
  expect(await tables()).toEqual(["a", "b", "schema_migrations"]);
  expect(await migrate(pool, dir)).toEqual([]);
});

test("applies only migrations added since the last run", async () => {
  await write("001_a.sql", "create table a (id int);");
  await migrate(pool, dir);
  await write("002_b.sql", "create table b (id int);");

  expect(await migrate(pool, dir)).toEqual(["2_b"]);
});

test("a failing migration rolls back and leaves earlier ones applied", async () => {
  await write("001_ok.sql", "create table ok (id int);");
  await write("002_bad.sql", "create table half (id int); select * from no_such_table;");

  await expect(migrate(pool, dir)).rejects.toThrow("migration 2_bad failed");
  expect(await tables()).toEqual(["ok", "schema_migrations"]);
  const { rows } = await pool.query("select version from schema_migrations");
  expect(rows).toEqual([{ version: 1 }]);
});

test("editing an applied migration is an error", async () => {
  await write("001_a.sql", "create table a (id int);");
  await migrate(pool, dir);
  await write("001_a.sql", "create table a (id bigint);");

  await expect(migrate(pool, dir)).rejects.toThrow("changed after it was applied");
});

test("concurrent runners apply each migration exactly once", async () => {
  await write("001_a.sql", "create table a (id int);");
  await write("002_b.sql", "create table b (id int);");

  const results = await Promise.all([migrate(pool, dir), migrate(pool, dir), migrate(pool, dir)]);
  expect(results.flat().sort()).toEqual(["1_a", "2_b"]);
});

test("rejects badly named and duplicate migration files", async () => {
  await write("1-a.sql", "select 1;");
  await expect(loadMigrations(dir)).rejects.toThrow("bad migration file name");

  await rm(join(dir, "1-a.sql"));
  await write("001_a.sql", "select 1;");
  await write("01_b.sql", "select 1;");
  await expect(loadMigrations(dir)).rejects.toThrow("duplicate migration version 1");
});

test("the repository's own migrations apply cleanly to an empty database", async () => {
  const applied = await migrate(pool);
  expect(applied[0]).toBe("1_event_log");
  expect(await tables()).toEqual(["events", "runs", "schema_migrations"]);
});

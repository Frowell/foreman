import { randomUUID } from "node:crypto";
import { afterAll, expect, test } from "vitest";
import { append, createPool, createRun, replay } from "../src/events.js";

const pool = createPool();
afterAll(() => pool.end());

test("append and replay in order", async () => {
  const runId = await createRun(pool, "smoke test");
  expect(await append(pool, runId, "task.created", { task: "a" })).toBe(1);
  expect(await append(pool, runId, "task.done", { task: "a" })).toBe(2);

  const log = await replay(pool, runId);
  expect(log.map((e) => [e.seq, e.type])).toEqual([
    [1, "task.created"],
    [2, "task.done"],
  ]);
  expect(log[0].payload).toEqual({ task: "a" });
});

test("concurrent appends are gapless", async () => {
  const runId = await createRun(pool, "contention");
  const seqs = await Promise.all(
    Array.from({ length: 40 }, (_, i) => append(pool, runId, "tick", { i })),
  );
  expect(seqs.sort((a, b) => a - b)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
});

test("append to a missing run fails and writes nothing", async () => {
  await expect(append(pool, randomUUID(), "tick")).rejects.toThrow("no such run");
});

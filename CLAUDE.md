# foreman

A multi-agent coding system plus the eval harness that measures it. Read
`docs/design.md` (how it works) and `docs/plan.md` (milestones, what's next)
before starting work.

## Layout

- `packages/runtime`: event log, migrations, and (from milestone 1)
  record/replay, branching and the foreman
- `packages/evals`: eval harness (milestone 3)
- `db/migrations`: numbered SQL migrations
- `lint/`: Biome GritQL plugins

## Commands

- `npm test`: all workspace tests, against the real Postgres in the dev container
- `npm run typecheck`, `npm run lint` (`npm run lint:fix` to apply fixes)
- `npm run migrate`: apply pending migrations to `DATABASE_URL`

## Rules

- **No mocks for the database.** Tests run against real Postgres. Tests that
  need their own schema create a throwaway database (see
  `packages/runtime/tests/migrate.test.ts`).
- **Never edit an applied migration.** Add a new numbered file. The runner
  rejects changed checksums.
- **Orchestrator code is deterministic** (`packages/runtime/src/orchestrator/`):
  no `Date.now()`, `new Date()`, `Math.random()`, timers, or I/O imports.
  Time, randomness, LLM calls and tool calls go through the Effects interface
  (design §2). Biome enforces this; don't suppress it.
- **Agent conversations are append-only.** Never edit an earlier message,
  the system prompt or the tool list of a running agent (design §5.2).
- **Linting is Biome, not ESLint.** typescript-eslint doesn't support
  TypeScript 7 yet.
- **This repository uses SHA-256 object IDs.** CI clones with `git clone`
  rather than `actions/checkout` for that reason.

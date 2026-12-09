# foreman

A multi-agent coding system, and the eval harness used to measure and improve it.

- **Runtime + foreman**: a deterministic control plane that runs a small team
  of coding agents (planner, coder, reviewer) against a repo. Every LLM call,
  tool call, scheduling decision and side effect is recorded in an append-only
  event log, so any run can be replayed exactly, with zero API calls, or
  branched at any step.
- **Evals**: a harness that scores runs of the foreman on a fixed task set.
  Because runs are replayable, it can do more than full reruns. It can branch
  a recorded run at step N, change one thing (a prompt, the model, a tool
  result) and re-execute only the steps after it. Both variants share the
  same history up to that step, which gives paired comparisons with lower
  variance at a fraction of the cost.

The aim is a measured improvement loop: eval results drive changes to the
foreman, and each change is backed by numbers.

**Docs:** [design](docs/design.md) (how it works and why) ·
[plan](docs/plan.md) (milestones, tasks, done criteria)

## Why determinism is hard here

LLM output is not the only source of randomness in a multi-agent coding
system. Replay also has to capture:

- **Scheduling order**: when agents run in parallel, which one acted first is
  itself an event.
- **Tool side effects**: branching at step N needs the repo as it was at
  step N. Each step commits to git (one worktree per agent), so any step can
  be restored.
- **The outside world**: test results, timeouts and clocks are recorded, so
  they can't change on replay.

## The branching caveat

A branched run measures a change *given a history that the old configuration
produced*. A new reviewer prompt might have changed what the coder did
earlier, and branching cannot see that. The harness reports which mode an
experiment used. Where earlier steps could plausibly react to the change, it
falls back to full reruns.

## Architecture

One repo, two packages, joined by a documented trace format:

```
packages/runtime   event log, record/replay, branching, agent scheduler, foreman
packages/evals     task set, graders, experiment runner, statistics, reports
docs/trace-format  the contract between the two packages
```

The harness depends only on the trace format and the runtime's
replay/branching interface, so it could later evaluate other agent systems
through an adapter.

## Evaluation design

- **Workload**: about 30 small coding tasks, each graded by its own unit
  tests. Grading is objective and costs nothing to run.
- **Experiments**: variants × tasks × k samples per task.
- **Metrics**: pass rate, cost, steps and wall time. With parallel agents,
  also coordination failures (merge conflicts, duplicated work, agents
  blocking each other).
- **Statistics**: paired differences with bootstrap confidence intervals.
- **LLM judges**, if added, are checked for agreement against human labels
  before being trusted.

## Milestones

1. **Record and replay**: every LLM and tool call is an event. Replaying a run
   reproduces it exactly with no API calls.
2. **Foreman v1**: planner, coder and reviewer run one at a time on the task
   set, graded by tests.
3. **Evals v1**: full reruns, k samples per task, pass rate and cost with
   confidence intervals. *First real numbers.*
4. **Branching**: snapshot the repo at each step, branch at step N with an
   override, re-run only the remaining steps, paired comparisons.
5. **Parallel agents**: worktree leases, recorded scheduling order,
   coordination metrics.
6. **Write-up**: a log of eval-driven improvements, a design doc and a demo.
7. **Foreman works on foreman** (stretch): the foreman takes this repo's own
   GitHub issues, opens PRs that a human reviews and merges, and reports
   merge rate and cost per merged PR.

Running agents one at a time comes before running them in parallel on
purpose: the evals are useful without parallelism, and coordination is where
scope grows fastest.

## Status

Milestone 0 (foundations) is done: npm workspaces, a migration runner, Biome
lint with the determinism rule, and CI. The append-only event log exists:
strictly ordered, gapless sequence numbers per run, safe under concurrent
writers, tested against real Postgres. Milestone 1 (record and replay) is
next.

## Run it

1. Open the folder in VS Code and choose "Reopen in Container"
   (or `devcontainer up --workspace-folder .`).
2. Once, inside the container: `ant auth login --no-browser`. Open the URL
   it prints, then paste the code back. The login is kept in a volume, so it
   survives rebuilds. `ant auth status` shows which credential is in use.
3. `npm test`

Auth: the Anthropic SDK and Claude Code read the `ant` login profile. An
`ANTHROPIC_API_KEY` in the environment overrides it, even an empty one, so
leave it unset unless you mean to use a key (CI, for example).
If calls start failing with auth errors, run `ant auth login` again.

## Layout

- `.devcontainer/` app container (Node 22, TypeScript) plus Postgres 17
- `packages/runtime/` event log and migration runner (record/replay and the
  foreman arrive from milestone 1)
- `packages/evals/` eval harness (milestone 3)
- `db/migrations/` numbered SQL migrations: add a file, then `npm run migrate`
- `lint/` Biome plugin that keeps orchestrator code deterministic
- `docs/` design and plan

Tests run against the real Postgres, no mocks. `npm run lint` and
`npm run typecheck` run the other checks, and CI runs all of them.

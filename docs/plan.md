# foreman: implementation plan

Milestones in build order. Each has concrete tasks and **done when** criteria
that can be checked. The design they implement is in [`design.md`](design.md);
section numbers below refer to it.

The project is presentable after **milestone 3**. Everything after that adds
depth, and the plan can stop at any milestone boundary and still be a
complete project.

## Decisions needed before milestone 2

These are yours to make. The defaults are what the plan assumes.

| Decision | Default | Why it matters |
|---|---|---|
| Model for each agent role | `claude-opus-5-5` everywhere, effort set per role | Biggest cost driver. Cheaper models (Sonnet 5.5, Haiku 5.5) are good *experiment variables*, but the baseline should be strong |
| Total API budget for the project | set a number before milestone 3 | Decides how many tasks × samples × variants are affordable. Milestone 3 measures cost per trial, so this can be revisited with real numbers |
| Task language | TypeScript with `node:test` | No dependencies, fast tests, same toolchain as the project |
| Refusal fallbacks | enabled (`fallbacks: "default"`), with trials that used one flagged | Disabling them avoids the model-switch confound, at the cost of more `errored` trials |

---

## Milestone 0: project foundations

- [x] Convert to npm workspaces: `packages/runtime`, `packages/evals`. Move
      `src/events.ts` and its test into `packages/runtime`.
- [x] Migration runner: `db/migrations/NNN_name.sql` plus a
      `schema_migrations` table, run by `npm run migrate`. Move the current
      schema into `001`. The runner stores checksums, so an edited applied
      migration is an error, and it uses an advisory lock, so concurrent
      runners are safe.
- [x] Lint with **Biome**, not ESLint: typescript-eslint doesn't support
      TypeScript 7 yet. The orchestrator determinism rule is
      `noRestrictedGlobals` plus `noRestrictedImports` plus a GritQL plugin
      (design §2).
- [x] GitHub Actions: lint, typecheck, migrate, test, with a Postgres 17
      service. Checkout uses `git clone` rather than `actions/checkout`,
      because of the SHA-256 repository.
- [x] `CLAUDE.md` with project conventions (no mocks, the determinism rules,
      where things live).

**Done when:** CI is green on a pull request, and changing the schema no
longer requires deleting the database volume.

## Milestone 1: record and replay

- [ ] Schema: `blobs` table, plus the new `runs` columns (design §4).
- [ ] Blob store: `put(bytes) → sha256` and `get(sha256)`, with deduplication.
- [ ] `Effects` interface plus `LiveEffects` and `ReplayEffects` (design §3).
- [ ] An LLM client wrapper: Messages API with a manual tool loop, append-only
      history, explicit `prefix_mismatch_behavior`, prompt caching, refusal
      and fallback recording. Request hashing uses canonical JSON (sorted
      keys).
- [ ] Divergence detection: replay compares request hashes and fails with
      the event seq and a diff on mismatch.
- [ ] Run lease and heartbeat (design §3.1). Resume after a crash means:
      replay, then continue live.
- [ ] A scripted fake model for tests that need no API calls.
- [ ] `docs/trace-format.md` v1 (design §4.1).
- [ ] CLI: `foreman replay <runId>` prints the run as a readable timeline.

**Done when:**
- A one-agent toy run (with file tools) recorded live replays with **zero
  API calls** and identical final repo state.
- A test that kills the worker at a random event and resumes it produces the
  same event log as a run that was never interrupted (fake model, 50 random
  kill points).
- A deliberately nondeterministic orchestrator (one that reads
  `Date.now()`) is caught by divergence detection.

## Milestone 2: foreman v1

- [ ] Workspace: create a run repo from the task's starting commit, give each
      agent its own worktree, snapshot after each mutating tool call (design
      §5.4).
- [ ] Tools (design §5.3), with `run_tests` using a fixed command and a
      timeout.
- [ ] Agents: planner, coder and reviewer. System prompts live in
      `packages/runtime/prompts/*.md`, versioned by content hash.
- [ ] Structured handoffs through strict tools, with one reminder and then
      `errored` (design §5.2).
- [ ] Orchestrator: plan → code → review loop with at most R rounds, budget
      enforcement, and `run.finished` with the outcome.
- [ ] Task format: `tasks/<id>/{task.md, repo/, tests/visible/,
      tests/hidden/, meta.json}`.
- [ ] Write 8–10 pilot tasks covering bug fixes, small features and
      refactors.
- [ ] CLI: `foreman run --task <id> [--config <file>]`.

**Done when:** the foreman solves at least some pilot tasks end to end, every
run replays exactly, and one run is checked in as a replay fixture for CI.

## Milestone 3: evals v1 (full reruns). *First real numbers.*

- [ ] Schema: `experiments`, `trials`, `grades`.
- [ ] Grader: hidden tests run in a clean checkout of the final snapshot,
      plus metrics derived from the trace (design §7.2).
- [ ] Experiment runner: arms × tasks × k samples, concurrency limit,
      resumable, budget cap, `--dry-run` cost estimate.
- [ ] Statistics: paired cluster bootstrap, per-task win/loss table, cost
      per passed task, minimum detectable effect (design §7.4), with tests
      against simulated data.
- [ ] Report: a Markdown report per experiment (tables plus a per-task
      breakdown) written to `reports/`.
- [ ] Pilot: run the baseline on the pilot tasks, calibrate task difficulty,
      and measure cost per trial.
- [ ] Complete the task set to about 30.
- [ ] **First real experiment**, such as reviewer prompt v1 vs v2 or reviewer
      effort `medium` vs `high`, and the first entry in `docs/improvements.md`.

**Done when:** one command runs an experiment and produces a report with
confidence intervals, and the first eval-driven change to the foreman is
recorded with its numbers.

## Milestone 4: branching

- [ ] `branch(parentRunId, atSeq, overrides)` (design §6.1).
- [ ] `BranchEffects`: replay through the branch point, then live with the
      overrides.
- [ ] Override types: model/effort, injected instruction, system prompt
      replacement (with `drop_block` and recorded drops), tool-result and
      handoff substitution (design §6.2).
- [ ] A selector language for branch points, such as
      `first(handoff where to=reviewer)`.
- [ ] Experiment `mode: { branch: <selector> }`, with arms from the same
      parent run back to back to keep the prompt cache warm.
- [ ] The validity rules in design §6.3, enforced by the runner where they
      can be checked.
- [ ] **Validation experiment:** the same comparison done as full reruns and
      as branches, with agreement and the cost ratio reported.

**Done when:** a branched experiment produces a report showing the cost
saving compared with full reruns, and the validation experiment's results go
into the write-up.

## Milestone 5: parallel agents

- [ ] The planner emits a subtask graph with dependencies, and the
      orchestrator runs several coders on independent subtasks.
- [ ] Scheduler decisions recorded as `sched.picked` (design §2). Replay
      reproduces the interleaving exactly.
- [ ] Worktree leases per coder, merge of each coder's work into the run's
      branch, and conflicts handed back to a coder.
- [ ] Coordination metrics: conflicts, duplicated edits, idle time spent
      waiting (design §7.2).
- [ ] Experiment: one coder vs N coders, comparing pass rate, cost and wall
      time.

**Done when:** a parallel run replays exactly, including the interleaving,
and the one-vs-N comparison is in the report.

## Milestone 6: write-up and demo

- [ ] `docs/improvements.md`: each eval-driven change, with its experiment,
      result and decision.
- [ ] A design write-up for readers (adapted from `design.md`, including the
      branching caveat and the validation result).
- [ ] Demos (GIF or short video): kill and resume a run; replay a run; branch
      an experiment.
- [ ] README rewritten for visitors: the problem, demo, results, how to run
      it.

## Milestone 7: foreman works on foreman (stretch)

The foreman takes issues from this repository, opens pull requests, and is
measured on real work. A human reviews and merges every PR. Design in
design §10.

**Prerequisites:** milestones 1–4 done. Milestone 5 is optional.

- [ ] **A container for each run.** Each run gets a Docker container with
      the run's worktree mounted. The dev container needs the
      docker-outside-of-docker feature, or a small runner service next to
      the database. Network access is off except during a dependency-install
      phase that allows only the package registry.
- [ ] **Shell tool.** `bash` inside the container, with a timeout per
      command and output capped and stored as a blob. It replaces
      `run_tests` for factory runs. The narrow tool set stays for eval tasks,
      so their results remain comparable.
- [ ] **GitHub access.** Calls go through Octokit with a fine-grained token
      limited to this repository: read and write issues and pull requests,
      and push only to `foreman/*` branches. Branch protection on `main`
      requires an approving review. The foreman never merges.
- [ ] **Intake.** Only issues with the `foreman` label are picked up, and
      only when the repository owner applied the label. This matters on a
      public repo, so strangers can't open issues that spend your API
      budget. A triage agent decides whether the issue is clear enough to
      attempt. If not, it posts clarifying questions as a comment and
      stops.
- [ ] **Output.** Branch `foreman/issue-<n>`, and a PR whose description
      gives a summary, the tests run, the cost, and the run ID for replay.
- [ ] **Review loop.** A "changes requested" review starts a new run
      branched from the final state of the previous run, with the review
      comments injected as an instruction. This reuses milestone 4.
- [ ] **Outcome tracking.** CI results and human decisions (merged, closed,
      changes requested) are recorded as `grade.recorded` events by polling
      the PR.
- [ ] **Factory report:** merge rate, cost per *merged* PR, review rounds per
      PR, and rework (a merged change reverted or fixed within 14 days).
- [ ] **Feed the task set.** A merged issue can become a new eval task: the
      starting commit, the issue text, and the tests from the merged PR as
      hidden tests.

**Done when:** at least 10 of foreman's own issues have been attempted, the
factory report is published in the write-up, and every merged PR went
through human review.

## Stretch goals

- Failure attribution through bisecting branch searches (design §8).
- An LLM judge for diff quality, calibrated against hand labels.
- A web UI for exploring runs (timeline, diffs between branches).

## Risks

| Risk | Mitigation |
|---|---|
| API cost grows faster than the budget | `--dry-run` estimates, per-experiment caps, branch mode, prompt caching, fake-model tests in CI |
| Tasks too easy or too hard, so no signal | Calibrate on the pilot. Target a baseline pass rate of 40–70% |
| Orchestrator code is accidentally nondeterministic | Biome determinism rule, divergence detection, kill-and-resume tests in CI |
| Thinking-block binding errors after a history edit | Append-only history, explicit `prefix_mismatch_behavior`, `"error"` in tests |
| Scope grows (especially in milestone 5) | Milestones 1–3 make a complete project on their own. Parallel agents come last |
| SHA-256 repository not supported by some tool | Checked in milestone 0. Recreate the repo as SHA-1 early if it fails |
| Milestone 7: an agent with a shell and push access does damage, or strangers trigger runs | A container per run with the network off, a token limited to one repository and `foreman/*` branches, only owner-applied labels trigger runs, branch protection, a budget per issue |
| Milestone 7 grows into a product | It stays a stretch goal, with a fixed "done when" of 10 issues. The narrow-tools eval path is unchanged |

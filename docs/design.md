# foreman: design

This document says how foreman works and why. [`plan.md`](plan.md) says what
gets built in what order. The README has the one-page summary.

## 1. Goals and non-goals

**Goals**

- G1. A run of the multi-agent coding system can be **replayed exactly**,
  with zero API calls, from its event log alone.
- G2. A run can be **branched** at any event: everything before the branch
  point is replayed, one thing is changed, and everything after it runs
  live.
- G3. A worker can **crash at any point** and the run resumes without
  repeating an LLM call or a tool action.
- G4. The eval harness can make **statistically sound claims** of the form
  "variant B changes pass rate by X (95% CI) compared with A", at a known
  cost.

**Non-goals**

- A general-purpose agent framework. There is one agent system, the foreman,
  and the runtime exists to serve it.
- Supporting several model providers. The runtime calls Claude through the
  Anthropic TypeScript SDK. Keeping the effect boundary narrow (section 3)
  leaves room for an adapter later, but nothing is built for it now.
- Running untrusted agents against real infrastructure. Eval runs get a
  small, fixed set of tools (section 5.3), not a shell. Factory mode
  (section 10) adds a shell only inside a container for each run.

## 2. The core rule: every nondeterministic input is an event

The foreman's orchestration code is deterministic: given the same inputs in
the same order, it makes the same decisions. Everything that could differ
between two executions goes through one boundary, the **effects** interface.
In live mode each effect is performed and recorded. In replay mode it is read
back from the log.

| Source of nondeterminism | Effect | Recorded as |
|---|---|---|
| Model output | `llm.call` | the request hash and the full response, including thinking blocks and usage |
| Tool results (file reads, test runs) | `tool.exec` | input, output, exit code, duration |
| Repo state | `repo.snapshot` | git commit ID after each mutating step |
| Scheduling between agents | `sched.pick` | which agent runs next, and the candidates it was chosen from |
| Clock | `clock.now` | timestamp |
| Randomness and IDs | none | IDs are derived from (run ID, seq), never random |

**Why recording instead of seeding.** Current Claude models reject
`temperature`, `top_p` and `top_k`, and even when those were accepted, the
same request never guaranteed the same output. Recording is the only way to
get exact replay.

**Detecting divergence.** In replay mode, every `llm.call` hashes the request
it is about to send and compares that hash with the recorded one. A mismatch
means orchestration code is not deterministic (for example, it iterated
something in a different order or read the clock directly). It fails loudly
with the event seq and a diff. The same check guards tool calls. This makes
"is replay exact?" testable, and it is the main regression test for the
runtime.

**Rules for orchestration code.** No `Date.now()`, no `Math.random()`, no
`crypto.randomUUID()`, no reads from the filesystem or network except through
effects. Biome enforces this inside `packages/runtime/src/orchestrator/`:
`noRestrictedGlobals` and `noRestrictedImports`, plus a GritQL plugin
(`lint/no-nondeterminism.grit`) for the specific calls.

## 3. Runtime architecture

```
 ┌───────────────────────────── packages/runtime ─────────────────────────────┐
 │                                                                            │
 │  Orchestrator (deterministic)        Effects                    Event log  │
 │  ┌──────────────────────────┐   ┌──────────────────┐   ┌──────────────────┐ │
 │  │ foreman: plan → code →   │──▶│ LiveEffects       │──▶│ runs, events,    │ │
 │  │ review loop, scheduler,  │   │  (call + record)  │   │ blobs (Postgres) │ │
 │  │ budget enforcement       │   │ ReplayEffects     │◀──│                  │ │
 │  └──────────────────────────┘   │  (read + verify)  │   └──────────────────┘ │
 │                                 │ BranchEffects     │                        │
 │                                 │  (replay to N,    │   Workspace            │
 │                                 │   then live)      │──▶ git repo + worktrees │
 │                                 └──────────────────┘                        │
 └────────────────────────────────────────────────────────────────────────────┘
```

```ts
interface Effects {
  llmCall(agent: AgentId, req: LlmRequest): Promise<LlmResponse>;
  toolExec(agent: AgentId, call: ToolCall): Promise<ToolResult>;
  snapshot(label: string): Promise<CommitId>;
  pick(candidates: AgentId[]): Promise<AgentId>;
  now(): Promise<Date>;
}
```

- **LiveEffects** performs the effect and appends the event in the same step.
  Ordering rule: a side effect is written to the log only after it completes.
  When a crash happens between finishing the action and logging it, the
  action is repeated on resume. That is safe because every tool is either
  read-only or idempotent given the snapshot (section 5.3). LLM calls repeat
  at most once per crash, and the repeat is visible as an extra API charge,
  not a correctness problem.
- **ReplayEffects** returns recorded results in order and verifies request
  hashes. It makes no API calls and runs no tools. It does check out recorded
  snapshots so that the repo matches.
- **BranchEffects** replays up to seq N, then switches to live, applying the
  overrides (section 6).

**Crash recovery (G3)** uses the same mechanism as replay: on restart, replay
the run's log to rebuild orchestrator state, then continue live from the last
event. There is no separate checkpoint format.

### 3.1 One worker per run

A run is owned by one worker process at a time, using a lease (`runs.leased_by`,
`runs.lease_expires_at`, renewed by heartbeat). The existing `append` already
takes a row lock on the run, which keeps sequence numbers gapless when
several writers append to the same run. The lease adds the higher-level
guarantee that two workers never drive the same run.

## 4. Data model

The existing `runs` and `events` tables stay. Additions:

```sql
-- runs: lineage, config, status, lease
alter table runs add column parent_run_id uuid references runs (id);
alter table runs add column branch_seq    bigint;        -- branched after this seq of the parent
alter table runs add column config        jsonb not null default '{}';  -- agents, models, prompts, budget
alter table runs add column status        text  not null default 'pending'; -- pending|running|passed|failed|errored
alter table runs add column leased_by     text;
alter table runs add column lease_expires_at timestamptz;

-- content-addressed storage for large payloads (requests, responses, file contents)
create table blobs (
    sha256 bytea primary key,
    bytes  bytea not null
);
```

**Event payloads stay small.** Large values (an LLM response, a file's
contents, test output) go into `blobs` and the event payload holds their
hashes. That keeps the event table quick to scan, and it makes branching
cheap: a branch copies the parent's prefix events (section 6.1) and shares
the same blobs.

**Migrations.** `db/init` only runs on an empty database volume. Milestone 0
replaces it with numbered files in `db/migrations/`, applied by a small
runner that records them in a `schema_migrations` table, so schema changes
no longer require deleting the volume.

### 4.1 Event types (trace format v1)

Every event has `{runId, seq, type, payload, at}`. Payload fields below.
`docs/trace-format.md` (written in milestone 1) is the versioned spec, and
it is the only contract the eval package depends on.

| Type | Payload |
|---|---|
| `run.started` | config hash, task ID, base commit |
| `agent.started` | agent ID, role, model, system prompt hash, tool names |
| `llm.requested` | agent ID, call index, request hash, request blob |
| `llm.responded` | agent ID, call index, response blob, `stop_reason`, usage, `model` that served it, `input_transformations` |
| `tool.called` | agent ID, tool name, input |
| `tool.returned` | agent ID, output blob, exit code, duration ms |
| `repo.snapshot` | commit ID, label |
| `sched.picked` | chosen agent, candidates |
| `handoff` | from agent, to agent, structured message (plan, subtask, review verdict) |
| `budget.exceeded` | limit, spent |
| `run.finished` | outcome, reason |
| `grade.recorded` | grader ID, score, details blob (written by the eval package) |

`llm.requested` is written before the call and `llm.responded` after it. A
request with no matching response means the worker crashed mid-call, so it
is re-issued on resume.

## 5. The foreman (system under test)

### 5.1 Agents and flow (v1, one agent at a time)

```
task ─▶ planner ─▶ plan (structured) ─▶ coder ─▶ diff ─▶ reviewer ─┬─ approve ─▶ run.finished
                                         ▲                          │
                                         └──── request_changes ◀────┘  (max R rounds)
```

- **Planner** reads the task and the repo and produces a plan: a list of
  subtasks with acceptance notes.
- **Coder** works through the subtasks using file tools and `run_tests`.
- **Reviewer** reads the diff and test output and returns
  `approve | request_changes{comments}`. After R rounds without approval
  (default 2), the run ends with the coder's latest state.

Agents never talk to each other directly. Every handoff goes through the
orchestrator as a `handoff` event, which is what makes handoffs visible,
gradeable and branchable.

### 5.2 Calling Claude

- Messages API with a manual tool loop (not the SDK's tool runner). The
  runtime has to intercept and record every request, and owning the loop is
  the simplest way to do that. Anthropic's hosted agent service is not an
  option here, because the whole point of the project is to own the loop.
- Default model `claude-opus-5-5` for every role, with `effort` set
  explicitly per role, since the default is `medium`. Model and effort are
  per-agent config, so they are also experiment variables.
- **Structured handoffs** (plan, review verdict) come back through a tool
  with `strict: true`, such as `submit_plan` or `submit_review`. Opus 5.5
  rejects forced `tool_choice`, so the system prompt tells the agent to
  finish by calling the tool. If it ends its turn without calling it, the
  orchestrator appends one reminder message. If it still doesn't call it, the
  run ends as `errored`, which is counted rather than retried silently.
- **Append-only conversations.** Each agent's message history only grows:
  the system prompt and tools are fixed when the agent starts, and thinking
  blocks are passed back unchanged. The API requires this, because a
  thinking block is only valid in the conversation that produced it. It also
  keeps the prompt cache warm. Every request sets
  `thinking.block_binding.prefix_mismatch_behavior` explicitly (beta
  `thinking-binding-controls-2026-08-01`), so behavior doesn't depend on the
  account's age. The default is `"error"`, so an accidental history edit
  fails loudly. Section 6.2 covers the deliberate exception.
- **Prompt caching** on the system prompt and tools, plus automatic caching
  on the growing message history. Branch experiments re-send long shared
  prefixes, so cache reads are a large share of the savings (section 7.5).
- **Refusals.** Requests enable the server-side fallback with
  `fallbacks: "default"`. The model that actually served each response is
  recorded in `llm.responded`. Any trial in which a fallback served a call is
  flagged in reports, because it is a confound.
- **Budgets.** Each run has a token and dollar cap computed from recorded
  usage. When it's hit, the orchestrator writes `budget.exceeded` and ends
  the run. Enforcement is decided from the log, so it replays exactly too.

### 5.3 Tools

Agents get a narrow, fixed tool set. There is no general shell.

| Tool | Notes |
|---|---|
| `list_files(path)` | read-only |
| `read_file(path, range?)` | read-only |
| `search(pattern, path?)` | read-only (ripgrep) |
| `write_file(path, content)` / `edit_file(path, old, new)` | mutates the agent's worktree, followed by `repo.snapshot` |
| `run_tests(filter?)` | runs the task's **visible** tests with a fixed command and a timeout |
| `submit_plan` / `submit_review` / `finish` | structured handoffs |

A narrow tool set keeps the experiments interpretable. It is also part of the
safety design: model-written code only runs inside the test runner, with a
timeout, inside the dev container. Running each task in its own container is
listed as later work.

### 5.4 Workspace

Each run gets a git repo created from the task's starting commit. Each agent
that edits code gets its own worktree, starting in v1 even though only the
coder edits. A snapshot is a commit on the run's branch, recorded by commit
ID. Restoring a branch point means `git checkout <commit>` in a fresh
worktree.

## 6. Branching (G2)

```ts
branch(parentRunId, atSeq, overrides): Promise<RunId>
```

### 6.1 Mechanics

1. Create a child run with `parent_run_id` and `branch_seq = atSeq`, and
   `config` set to the parent's config with the overrides applied.
2. Copy the parent's events 1..atSeq into the child. Their payloads point at
   the same blobs, so the copy is cheap. Each run is then self-contained for
   replay and grading.
3. Restore the workspace to the latest `repo.snapshot` at or before `atSeq`.
4. Run the orchestrator with `BranchEffects`: replay through `atSeq`, then
   live with the overrides.

**Branch points** are chosen by selectors rather than raw seq numbers, so
that one experiment can branch hundreds of runs at "the same place". For
example: `first(handoff where to=reviewer)`,
`before(llm.requested where agent=coder, callIndex=3)`,
`after(tool.returned where tool=run_tests and exitCode!=0)`.

### 6.2 Override types and how they interact with the API

| Override | Example | How it's applied |
|---|---|---|
| Model / effort | reviewer: Opus 5.5 to Sonnet 5.5 | New requests use the new model. Earlier thinking blocks came from a different model, so the API drops them (`model_binding_mismatch`); that is expected and recorded |
| Inject instruction | append "check edge cases for empty input" to the coder at step N | Appended as a `role: "system"` message. The history stays append-only, so earlier thinking stays valid |
| Replace system prompt | reviewer prompt v2 | Requires changing an earlier part of the conversation. Requests set `prefix_mismatch_behavior: "drop_block"`, so earlier thinking blocks are dropped and the drop is recorded via `input_transformations`. When the agent starts *after* the branch point (the usual case for reviewer variants), nothing is dropped |
| Substitute a tool result | make test output at step N show a different failure | The recorded tool result is replaced at the branch point (a counterfactual "what if the agent had seen X") |
| Substitute a handoff | replace the plan with a hand-written better plan | Same idea, applied to a `handoff` event |

The prompt-variant row is the subtle one, and the report states which branch
mode each experiment used.

### 6.3 Validity caveat

A branched run measures a change **given a history produced by the old
configuration**. If reviewer prompt v2 would have changed the coder's
behavior earlier (because the coder anticipates a stricter review, say), a
branch at the review step can't see that effect. Rules the harness follows:

- A change to an agent's configuration is branched no earlier than that
  agent's first request in the run. Branching any earlier makes no sense,
  because the change has nothing to affect yet.
- An effect that could reach backwards (prompts shared by several agents, or
  planner changes) uses **full reruns**.
- For at least one experiment, the write-up includes a **validation check**:
  the same comparison done both ways (branched and full reruns), with the
  agreement reported. This is what earns the branching method its trust.

## 7. Eval harness (`packages/evals`)

### 7.1 Task set

- About 30 tasks, each a small TypeScript repo: bug fixes, small features,
  and refactors that must keep behavior. Tests use `node:test`, so there are
  no dependencies to install and runs are fast.
- **Written for this project**, not drawn from public benchmarks, so the
  models can't have seen them in training.
- **Visible tests** that agents can run, plus **hidden tests** used only for
  grading. Agents can't overfit to tests they can't see.
- **Calibrated during a pilot**: tasks that every configuration passes, or
  none does, carry no signal and are rewritten. Target a baseline pass rate
  of 40–70%.
- Each task has an ID, a version and a difficulty tag. Changing a task bumps
  its version, and results are always reported per task version.

### 7.2 Graders

- Primary: hidden tests pass (binary), plus the fraction of tests passing.
- Secondary, from the trace: cost, tokens, LLM calls, wall time, review
  rounds, number of files touched compared with a reference solution.
- Later, coordination metrics for parallel runs: merge conflicts, duplicated
  work, idle time spent waiting.
- An LLM judge, for example on diff quality, is only added with a
  calibration set: about 50 diffs labeled by hand, and agreement (Cohen's κ)
  reported before any judge score appears in a result.

### 7.3 Experiments

```ts
defineExperiment({
  name: "reviewer-prompt-v2",
  baseline: "configs/foreman-v1.ts",
  variants: { v2: { agents: { reviewer: { systemPrompt: "prompts/reviewer-v2.md" } } } },
  tasks: "all",
  samples: 5,                       // k samples per (task, arm)
  mode: { branch: "first(handoff where to=reviewer)" },  // or "full"
  budget: { usd: 40 },
});
```

- Experiments, trials and grades are rows in Postgres, so an interrupted
  experiment resumes where it stopped.
- The runner has a concurrency limit and retries on rate limits. The SDK
  already retries 429 and 5xx errors; the runner adds backoff between
  trials.
- Before spending money, `--dry-run` estimates cost from recorded usage of
  earlier runs.

### 7.4 Statistics

- The unit of analysis is the **task**. Samples within a task are
  correlated, so the confidence interval comes from a **cluster bootstrap**:
  resample tasks, then samples within each task. Treating all samples as
  independent would make the intervals too narrow.
- Comparisons are **paired** by task. In branch mode, the two arms share a
  history prefix, so the pairing reaches down to the individual run.
- The report includes: difference in pass rate with a 95% CI, the per-task
  table of wins, losses and ties, cost per arm, and cost per *passed* task.
- **Power.** After the pilot, estimate per-task variance and report the
  smallest effect the planned design (tasks × samples) can detect, so a null
  result reads as "no effect larger than X" instead of "no effect".

### 7.5 Cost model

Cost per trial is measured, not assumed: milestone 3 records actual usage per
role. Branch mode is cheaper for two reasons. Events before the branch point
cost nothing, and arms branched from the same parent re-send the same prefix,
so running them back to back (within the one-hour cache TTL) turns most input
tokens into cache reads.

## 8. Failure attribution (stretch)

For a failed run, find the earliest event where a single intervention (for
example, injecting a hint or substituting a better plan) turns the outcome
into a pass more often than a chosen threshold. Search with branches,
bisecting over handoff events first. The output assigns blame per agent or
step, and the results across the task set become their own section of the
write-up.

## 9. Testing strategy

- **Real Postgres, no mocks**, as now.
- **Replay as the fixture format.** Tests that involve the LLM replay
  recorded runs that are checked in as fixtures (`fixtures/runs/*.jsonl` plus
  blobs). CI never calls the API and stays deterministic.
- **Determinism tests.** Record a run live, replay it, and assert that the
  request hashes match and the final state is identical. Kill the worker at a
  random event, resume it, and assert that the event log matches a run that
  was never interrupted. Use a scripted fake model as well, so these tests
  are free.
- **Statistics tests.** Check the bootstrap against known distributions
  (coverage of the CI over simulated data).
- **CI.** GitHub Actions with a Postgres service container. The repository
  uses SHA-256 object IDs, so the first CI milestone confirms that checkout
  works with them.

## 10. Factory mode: foreman works on foreman (milestone 7, stretch)

Factory mode points the foreman at this repository's own GitHub issues. It
reuses the runtime unchanged and changes four things around it:

| | Eval mode | Factory mode |
|---|---|---|
| Work comes from | the fixed task set | GitHub issues labeled `foreman` by the repository owner |
| Tools | narrow fixed set (§5.3) | `bash` inside a container for each run, network off except for package installs |
| Quality signal | hidden tests | CI, human review, rework within 14 days |
| Output | final repo state | a branch and a pull request. Humans merge |

**Flow.** issue → triage agent (attempt, or ask clarifying questions) →
planner, coder, reviewer as in §5.1 → push `foreman/issue-<n>` → open a PR →
watch CI and the review. A "changes requested" review becomes a **branch**
(§6) from the previous run's final state, with the review comments injected
as an instruction. Review rounds therefore use the same machinery as
experiments, and every round can be replayed.

**Containment.** The agent can execute arbitrary code, so the boundary is
the container, not the tool list:
- No secrets inside the container.
- The GitHub token stays with the orchestrator, outside the container.
- The token can push only to `foreman/*` branches.
- Branch protection on `main` means nothing reaches it without an approving
  human review.
- Runs start only from owner-applied labels, so on a public repository a
  stranger's issue can't spend the API budget.

**Why it's in the project.** It tests the system on work the task set
didn't anticipate, and it turns "could this be a code factory?" into
measured numbers: merge rate and cost per merged PR. Merged issues can also
flow back into the task set (§7.1) as new tasks, with the merged PR's tests
as hidden tests, so the factory adds to the eval set over time.

# Agent Harness

**OpenCode plans · Antigravity writes code · Codex audits — repeat until the plan is done.**

A small, dependency-free multi-agent coding harness for Node.js 22+. A deterministic
outer state machine (not an LLM) owns the loop: it splits work into bounded phases,
routes each role to a provider CLI, runs your checks, audits and gates every phase,
commits approved phases on a dedicated branch, and saves state after every step so
any run can be resumed later.

- No npm dependencies — Node 22 built-ins only.
- Roles are fixed in a validated config and can be swapped between the three CLIs.
- Every handoff is a file in the run directory (`<repo>/.harness/runs/<runId>/`).
- Every structured response is validated JSON with one automatic repair retry.
- Bounded rounds; a stuck phase pauses as `blocked` instead of looping forever.
- Never pushes, never merges, never commits to your base branch.

The full design spec lives in [PLAN.md](PLAN.md).

---

## The loop

```
goal
 │
 ├─ plan       OpenCode (read-only) writes a phased plan (JSON)
 ├─ planReview Codex (read-only) approves or asks for revisions (≤ maxPlanRevisions)
 ├─ planGate   human approves (or auto with gates.plan="auto" / --yes)
 │
 └─ for each phase:
     ├─ implement  Antigravity (only writer) edits the working tree
     ├─ checks     harness runs config.checks + phase.checks
     ├─ audit      Codex (read-only) checks every acceptance criterion
     ├─ gate       OpenCode (read-only) approves or lists must-fix items
     ├─ commit     git commit "harness(<runId>): phase N - <title>"
     └─ next phase (previous notes passed along)
```

A rejection at **plan review**, **checks**, **audit**, or **gate** sends concrete feedback
back to the implementer (or planner) for a new round. When the round budget is spent the
run is saved as `blocked`; `harness resume <runId> --extra-rounds N` adds rounds and
continues from the saved feedback.

---

## Requirements

| Tool | Why | Notes |
|---|---|---|
| Node.js ≥ 22 | runs the harness | ESM, no dependencies |
| git | branches, diffs, per-phase commits | target repo must be a clean git repo with at least one commit |
| [OpenCode CLI](https://opencode.ai) | default planner + gate | `npm i -g opencode-ai`, then run `opencode` once to configure a provider. Default model is the free `opencode/deepseek-v4.1-flash-free` (`agent: "plan"`). |
| [Codex CLI](https://github.com/openai/codex) | default plan reviewer + auditor | `npm i -g @openai/codex` (0.180.0+), then `codex login`. Uses read-only sandbox. |
| [Antigravity CLI](https://antigravity.google) (`agy`) | default implementer | see below. Optional if you route the implementer to another provider. |

### Install the Antigravity CLI (`agy`)

PowerShell:

```powershell
irm https://antigravity.google/cli/install.ps1 | iex
```

Open a new terminal, run `agy` once interactively and sign in (headless runs reuse the
cached credentials). `agy models` lists available model slugs if you want to pin one in
`roles.implementer.model`.

No `agy` yet? You can still use the harness by pointing the implementer at a provider
that is installed (see [Swapping roles](#swapping-roles)).

---

## Quick start

From the harness checkout (`C:\Users\MAYURESH\Desktop\Project\Harness`), optionally put
`harness` on your PATH with `npm link`; otherwise call `node bin/harness.js` directly.

```powershell
# 1. In the project you want to change (must be a clean git repo with a commit)
cd C:\path\to\your-repo

# 2. Write harness.config.json (uses built-in defaults)
node C:\Users\MAYURESH\Desktop\Project\Harness\bin\harness.js init

# 3. Edit harness.config.json — at minimum set your "checks" commands, e.g.
#    "checks": ["npm test"]

# 4. Verify CLIs, config and repo cleanliness
node C:\Users\MAYURESH\Desktop\Project\Harness\bin\harness.js doctor

# 5. Plan, implement, audit and commit phase by phase
node C:\Users\MAYURESH\Desktop\Project\Harness\bin\harness.js run "Add a --verbose flag to the CLI and cover it with tests"
```

What happens:

1. The harness refuses to start on a dirty tree, creates branch `harness/<runId>`
   and the run directory `.harness/runs/<runId>/`.
2. OpenCode drafts a plan; Codex reviews it; if `gates.plan` is `human` (default) you
   see the plan in the terminal and answer `y` to approve (or `n` + feedback to replan).
3. For each phase, Antigravity edits files, the harness runs checks, Codex audits
   against the acceptance criteria, OpenCode gates, and the harness commits the phase.
4. When all phases are committed you are left on `harness/<runId>` with one commit per
   phase and a `summary.md` in the run directory. Inspect with `git log`, merge or open
   a PR yourself — the harness never pushes or merges.

Exit codes: `0` completed/ok · `1` error/failed · `2` blocked or waiting for a human ·
`3` usage error.

---

## Commands

```
harness doctor [--repo <path>] [--config <path>]
harness init [--repo <path>] [--force]
harness run "<goal>" [--repo <path>] [--config <path>] [--yes]
                     [--phases N] [--rounds N] [--plan-revisions N]
                     [--plan-file <plan.json>]
harness resume <runId> [--repo <path>] [--config <path>] [--yes] [--extra-rounds N]
harness status <runId> [--repo <path>] [--config <path>]
harness runs [--repo <path>] [--config <path>]
harness --help | --version
```

| Command | What it does |
|---|---|
| `run` | Preflight → create branch + run dir → plan → per-phase implement/check/audit/gate/commit. |
| `resume` | Continue a `blocked`, `failed`, or `awaiting_human` run from its saved state. Verifies you are on the run's branch first. |
| `status` | Print status, stage, branch, plan progress, phases, commits, error/artifact paths and recent events. Does not run anything. |
| `runs` | List run directories under `<repo>/.harness/runs` with status/stage/phase/round/goal. |
| `init` | Write `harness.config.json` from the built-in defaults (use `--force` to overwrite). |
| `doctor` | Check Node, git, config, each provider binary + `--version`, role routing and target repo state. Exit 0 iff nothing fails. |

| Flag | Commands | Meaning |
|---|---|---|
| `--repo <path>` | all | Target git repository (default: current directory; resolved to the git root). |
| `--config <path>` | run/resume/status/runs/doctor | Config file (default: `<repo>/harness.config.json`, else built-in defaults). |
| `--yes`, `-y` | run/resume | Auto-approve human gates (plan approval and commit approval). |
| `--phases N` | run | Override `limits.maxPhases` (1–50). |
| `--rounds N` | run | Override `limits.maxRoundsPerPhase` (1–20). |
| `--plan-revisions N` | run | Override `limits.maxPlanRevisions` (0–10). |
| `--plan-file <file>` | run | Skip planning: use a pre-approved plan JSON directly (validated before anything starts). |
| `--extra-rounds N` | resume | Add N rounds to the phase round budget for this run. |
| `--force` | init | Overwrite an existing `harness.config.json`. |

### Pre-approved plans (`--plan-file`)

Useful for zero-credit iteration or for hand-editing a plan. The file is the same JSON
shape the planner outputs:

```json
{
  "title": "Add --verbose flag",
  "summary": "Add the flag, wire it through the CLI and cover it with a test.",
  "phases": [
    {
      "title": "Add flag parsing",
      "description": "Parse --verbose in the CLI and expose the option object.",
      "acceptance": ["--verbose is accepted and stored on the options object"],
      "checks": ["npm test"]
    },
    {
      "title": "Document and test",
      "description": "Add CLI output using the flag and a test for it.",
      "acceptance": ["a test covers --verbose output", "README mentions --verbose"],
      "checks": ["npm test"]
    }
  ]
}
```

`harness run "<goal>" --plan-file plan.json` skips the planner and plan reviewer and
goes straight to the plan gate (or to implementation with `--yes` / `gates.plan="auto"`).

---

## Configuration

`harness.config.json` lives at the repo root (or pass `--config`). Every field is
optional; missing fields fall back to [harness.config.example.json](harness.config.example.json)
(the built-in defaults). Unknown fields are ignored; invalid values are rejected with a
clear error before a run starts.

```jsonc
{
  "roles": {
    "planner":      { "provider": "opencode",    "agent": "plan", "model": "opencode/deepseek-v4.1-flash-free" },
    "planReviewer": { "provider": "codex",       "model": null },
    "implementer":  { "provider": "antigravity", "model": null },
    "auditor":      { "provider": "codex",       "model": null },
    "gate":         { "provider": "opencode",    "agent": "plan", "model": "opencode/deepseek-v4.1-flash-free" }
  },
  "providers": {
    "opencode":    { "command": "opencode", "extraArgs": [] },
    "codex":       { "command": "codex",    "extraArgs": [] },
    "antigravity": { "command": "agy", "mode": "auto", "skipPermissions": false, "extraArgs": [] }
  },
  "checks": [],
  "limits": {
    "maxPhases": 6,
    "maxRoundsPerPhase": 3,
    "maxPlanRevisions": 2,
    "agentTimeoutMinutes": 30,
    "checkTimeoutMinutes": 15
  },
  "gates": { "plan": "human", "commit": "auto" },
  "stateDir": ".harness/runs",
  "branchPrefix": "harness/"
}
```

### Roles

Providers: `opencode`, `codex`, `antigravity`. Each role object needs `provider`; optional
fields: `model` (string or `null` = provider default), `agent` (OpenCode `--agent`),
`mode` (Antigravity: `auto`, `accept-edits`, `plan`), `effort` (Antigravity `--effort`),
`extraArgs` (array of strings appended to the CLI call).

- Only the `implementer` gets write permissions (`--sandbox workspace-write` for Codex,
  `--mode=<auto>` for agy). The other roles are read-only.
- `planner` / `gate` default to OpenCode's `plan` agent with a free model; the run
  records token/cost metadata from OpenCode's JSON stream in the stage output logs.
- `planReviewer` / `auditor` get JSON Schema enforcement from Codex (`--output-schema`).
- Role names are fixed; providers are swappable.

### Swapping roles

```jsonc
// No agy installed yet? Use Codex (workspace-write sandbox) as the implementer:
"roles": {
  "implementer": { "provider": "codex", "model": null }
}
```

Other examples: route the `gate` to `codex` for a different model family, or set the
`planner`/`gate` model to another OpenCode model slug (`opencode models`). `harness doctor`
prints the current routing line. It only fails on a missing provider binary when some role
still uses that provider; a provider you have swapped away from is just a warning.

### Providers

- `command`: binary name on PATH or a full path (e.g. `"C:\\Tools\\agy.exe"`).
- `extraArgs`: extra CLI arguments appended to every call of that provider.
- `antigravity.mode`: default mode for the implementer (`auto` by default;
  `accept-edits` is also write-capable).
- `antigravity.skipPermissions`: when true adds `--dangerously-skip-permissions` to
  write-capable agy calls. Off by default — turn on only if your agy setup needs it.

### Checks

`checks` (global) plus each phase's `checks` are shell commands run from the repo root
after every implementation, deduplicated while preserving order. They run through the
platform shell (`cmd.exe` on Windows, `/bin/sh` elsewhere) with
`limits.checkTimeoutMinutes` per command. Non-zero exit fails the check and sends the
output tail back to the implementer. Empty checks are skipped and noted to the auditor.

Keep checks fast, non-destructive and deterministic (`npm test`, `npm run build`,
`pytest -q`, …). Never put deploy/publish/network/destructive commands here.

### Limits and gates

- `maxPhases` caps how many phases a plan may have (also enforced during plan validation).
- `maxRoundsPerPhase` bounds implement→check→audit→gate attempts per phase.
- `maxPlanRevisions` bounds planner revisions after plan-reviewer rejections. A human
  plan rejection does not consume this budget.
- `gates.plan`: `"human"` (approve the plan in the terminal) or `"auto"`.
- `gates.commit`: `"human"` (confirm before each phase commit) or `"auto"`.
- `--yes` approves all human gates for that invocation.
- `stateDir` (default `.harness/runs`) and `branchPrefix` (default `harness/`) control
  where run state lives and how branches are named.

### Human gates without a TTY

Plan approval and commit approval need an interactive terminal. If stdin/stdout are not
a TTY (CI, scripts, agent shells) and `--yes` was not passed, the run does **not** fail:
it saves `status: "awaiting_human"` and exits with code `2`.

- Re-run `harness resume <runId> --repo <path>` in a real terminal to answer the prompt, or
- `harness resume <runId> --repo <path> --yes` to auto-approve.

Resuming after a gate was already approved (e.g. a crash or failed commit right after)
does not call the gate provider again.

---

## Resume, state and artifacts

Everything about a run lives in `<repo>/.harness/runs/<runId>/` and that directory is
added to `<gitDir>/info/exclude` (local only — never committed, no `.gitignore` edit):

```
.harness/runs/<runId>/
  state.json        full resumable state, written atomically after every transition
  events.jsonl      append-only event log ({ts, type, stage, phase, round, message, data})
  goal.md
  summary.md        final (or current) human-readable summary
  plan/
    round-01/       planner draft: brief.md, response.txt, *.stdout/stderr.log, plan-draft.json
    review-01/      plan reviewer: brief.md, response.txt, plan-review.json, native-output.json
    revise-01/      planner revision (when the reviewer asked for changes)
    final/plan.json approved plan
  phases/phase-01/round-01/
    implement/      brief.md, response.txt, summary.txt, provider logs
    checks.json     commands, exit codes, timing, output tails
    checks.log      combined check output
    audit/          brief.md, response.txt, audit.json, changes.txt, native-output.json
    gate/           brief.md, response.txt, gate.json, changes.txt
    repair-1/       one repair retry directory if structured output was invalid (parse-error.txt)
  schemas/          JSON schemas passed to providers for native structured output
```

### Resuming

```powershell
harness status <runId> --repo <path>     # see status, stage, error, artifacts, recent events
harness resume <runId> --repo <path>     # continue
```

- The run must be resumed on the branch saved in its state (`harness/<runId>`).
  Otherwise `resume` exits 1 with the exact `git switch` command to run.
- Resume uses the **config saved in `state.json`**, not the current config file. If the
  config file on disk changed you will see a warning; `--config` is only used to locate
  the run directory and for this comparison. `--yes` still applies to gates.
- Human gates (`gates.plan`, `gates.commit`) and `--yes` are re-evaluated from the saved
  run config; passing `--yes` on resume approves any pending gate.
- A `blocked` run at `checks` or `gate` with no rounds left refuses to resume without
  extra budget (`resume_refused` event, exit 2). Add `--extra-rounds N` to continue with
  the saved feedback in a new round.
- Any stage is safe to resume: if the process died mid-call, that call simply runs again
  and overwrites its stage artifacts. SIGINT prints the resume command and exits 130.

### What `blocked` vs `failed` mean

- `blocked`: recoverable halt — rounds exhausted, a provider call failed (binary missing,
  timeout, non-zero exit, auth), or two invalid structured outputs in a row. Error
  details and the artifact directory are in `state.json` / `status` / `summary.md`.
- `failed`: unexpected internal error (bug) — state and stack are saved.
- `awaiting_human`: a human gate needs input and the session is non-interactive.

---

## Safety model

- **Only the implementer writes.** Planner, plan reviewer, auditor and gate run with
  read-only instructions and read-only CLI flags (Codex `--sandbox read-only`,
  OpenCode `plan` agent, agy `--mode=plan` default).
- **Dedicated branch, per-phase commits.** Each run creates `<branchPrefix><runId>`
  from the clean base commit and commits once per approved phase with
  `harness(<runId>): phase N - <title>`. It never pushes, force-updates, merges, or
  switches back automatically.
- **Clean start.** `run` refuses non-git directories, repos with no commits, and dirty
  working trees. The base branch and commit are recorded in the run state/summary.
- **Bounded effort.** `maxPlanRevisions`, `maxRoundsPerPhase`, agent timeouts
  (`agentTimeoutMinutes`), check timeouts (`checkTimeoutMinutes`) and plan phase count
  (`maxPhases`) are enforced by the harness, not by the models.
- **Validated JSON or nothing.** Plan, plan review, audit and gate outputs are checked
  against hand-written validators (and native JSON Schemas where the provider supports
  them). One repair retry is attempted; still-invalid output blocks the run with the
  raw response and `parse-error.txt` saved. Audits must cover every acceptance
  criterion; the gate may not approve a rejected audit.
- **Explicit rejection feedback.** Check failure output, audit must-fix items and gate
  must-fix items are written into the implementer's next brief. The implementer is told
  not to edit tests/check configuration to make checks pass unless the phase asks for it.
- **Git hooks still apply.** If a pre-commit hook rejects a phase commit the run blocks
  with `commit-failed`; fix the hook and `resume` — the approved gate decision is reused.
- **Caveat.** The harness is an orchestrator, not a security sandbox. Provider CLIs run
  with your OS user's permissions; review your provider configs, `extraArgs`, and
  `skipPermissions` choices accordingly. Use a disposable clone or worktree for risky
  goals.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Not a git repository` / `no commits yet` | `run` needs a git repo with at least one commit. `git init`, commit, retry. |
| `Working tree is not clean` | Commit or `git stash` your changes; the harness starts only from a clean tree. |
| `harness doctor` shows `agy` not found (✗) | A role still uses `antigravity`. Install Antigravity CLI (see above) + open a new terminal, set `providers.antigravity.command` to the full path, or swap the implementer to another provider. If no role uses `agy` the check is only a warning (`!`). |
| `Antigravity CLI is not signed in` | Run `agy` once interactively to sign in; headless runs reuse cached credentials. |
| Codex fails with a model/auth error | Run `codex login`, check `codex --version` (0.180.0+), or set `roles.<role>.model` to a model your account can use. |
| Run pauses with `awaiting_human` (exit 2) | Re-run `harness resume <id> --repo <path>` in an interactive terminal, or add `--yes`. Set `gates.plan`/`gates.commit` to `"auto"` to skip gates. |
| `Run ... is blocked at stage "checks"` / `"gate"` and resume says `No rounds left` | Inspect `harness status <id>` and the artifact dir, then `harness resume <id> --repo <path> --extra-rounds 2`. |
| `did not return valid structured output after one repair retry` | Open the named `repair-1/parse-error.txt` and `response.txt`; the error lists each validation failure. Fix the prompt/config or model choice, then `resume`. |
| `Repository is on branch "..." but run ... expects "harness/..."` | `git -C <repo> switch harness/<runId>` then `resume` again. |
| `Config file ... differs from the config saved with run ...` | Expected on resume: the run keeps its original config snapshot. Start a new run to pick up config edits. |
| `git commit failed` (blocked, `commit-failed`) | Usually missing `git config user.name` / `user.email` or a rejecting hook. Fix, then `resume` (gate is not re-called). |
| `Invalid harness config: ...` | The message names the bad field. Compare with `harness.config.example.json`. |
| Plan validation fails with `phases must contain at most N phases` | The planner exceeded `maxPhases` (or `--phases`); raise the limit or make the goal narrower. |
| Warning: `--ignore-user-config` is not used on Windows | By design: Codex on Windows needs user config for sandbox elevation. Do not add it. |

Logs for every provider call are saved next to the stage artifacts
(`*.stdout.log`, `*.stderr.log`, `response.txt`), and `events.jsonl` is the full story of
what happened and when.

---

## Development

```powershell
cd C:\Users\MAYURESH\Desktop\Project\Harness
node --test                 # full suite (fake CLIs; no model calls, no credits)
node bin/harness.js --help
node bin/harness.js doctor
```

Tests are free: provider CLIs are replaced by fake Node scripts (`test-utils/fake-cli.js`
for adapter tests, `test-utils/fake-flow.js` for end-to-end CLI tests). Real-model smoke
checks are manual.

```
bin/harness.js          thin entry point → src/cli.js
src/cli.js              argument parser + commands + exit codes
src/runner.js           state machine: createRun / runLoop / resumeRun / renderSummary
src/state.js            run dirs, state.json, events.jsonl, listing
src/git.js              git helpers (branch, status, diffs, exclude, commit)
src/checks.js           shell check runner + feedback formatting
src/prompts.js          brief builders + prompts/*.md templates
src/schemas.js          JSON Schemas + validators for plan/review/audit/gate
src/providers/          opencode, codex, antigravity adapters + dispatch
src/doctor.js           environment diagnostics
src/config.js, defaults.js, util.js, json.js, exec.js
prompts/                role prompts (planner, review, revise, implement, audit, gate, repair)
test/                   node:test suites (unit, adapters, runner, CLI)
test-utils/             fake CLIs + temp repo helpers
examples/               demo-repo + codex-implementer config + walkthrough for a real run
PLAN.md                 full design spec, roadmap, progress log
```

---

## Status — v0.1.0

- Phases 0–5 complete: core runtime, provider adapters, orchestrator, CLI, tests, docs,
  and a real multi-phase end-to-end run (`examples/`, see [examples/README.md](examples/README.md)).
- Real-model verification: OpenCode 2.4.1 (planner + gate) and Codex 0.180.0 (plan
  reviewer + auditor + workspace-write implementer stand-in) completed a 3-phase run on
  the scratch demo repo with all checks, audits, gates and per-phase commits passing.
- The default Antigravity implementer path is covered by fake-CLI and CLI end-to-end
  tests, but a real `agy` run awaits `agy` installation + interactive login on the target
  machine (the `harness doctor` check is a warning, not a failure, while no role uses
  `antigravity`). See `PLAN.md` §13–§14 for exact status and commands.

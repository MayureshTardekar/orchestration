# Agent Harness — Project Plan (single source of truth)

## Local workspace extension

The original v1 design below describes the CLI. The new local UI also supports bounded conversations.
Keep the same runner, adapters and validation. Each run has a shared transcript in `agent-talk.md`
generated from structured messages, with explicit senders and recipients. Include recent exchanges
and pinned student instructions in provider briefs. The writer can consult the planner or auditor
once per attempt. The planner proposes a writer, the student decides at plan approval. Count calls
including retries and consultations against a user-set limit. Pause for plan and commit decisions.
Use a zero-credit scripted example isolated from student projects. Bind the UI to loopback.
Check branch, HEAD and the reviewed tree before committing. Keep run data out of worktrees.

> **What this is:** our own small, transparent multi-agent coding harness for **OpenCode + Antigravity + Codex**.
> **Where:** `C:\Users\MAYURESH\Desktop\Project\Harness`
> **Created:** 2026-12-30
> **How to resume after a break:** read this file → open **§14 Progress** → find the first unchecked task → read that phase's tasks → run `node --test` → continue. Update the Progress section as you finish tasks.

---

## 1. The idea (in one paragraph)

We want multiple AI coding agents, each from a different tool, to cooperate on one repo over several phases:

- **OpenCode** = planner + final gate/approver (cheap/free models, read-only roles)
- **Antigravity** (`agy` CLI) = implementer (has the most credits, and it is the only writer)
- **Codex** = independent auditor/reviewer (different model family, read-only)

They do **not** free-form chat. A deterministic Node.js program (the harness) owns a state machine and passes structured artifacts (plan, brief, diff, check results, review JSON) between them. The loop repeats per phase until the gate approves, then the harness commits the phase and moves on — with hard limits on rounds, timeouts, and optional human gates.

Borrowed proven patterns from existing tools (Claw Orchestrator, Modex, Autoloop, agent-layers, agent-delegation):

1. Deterministic orchestrator + passive workers (agents never decide routing).
2. Fixed role → provider routing in config (swap providers without touching code).
3. Headless CLI adapters (`opencode run`, `agy -p`, `codex exec`).
4. File/git-based handoffs; fresh context per step.
5. Harness-run checks (exit codes are truth, not the agent's claim).
6. Writer ≠ reviewer (different model family) and reviewers are read-only.
7. Bounded loops (max rounds, max plan revisions, timeouts).
8. Git checkpoint per approved phase, dedicated run branch.
9. Resumable state (`state.json`), artifacts on disk.
10. Human gates for the plan (and optionally before commits).

**v1 non-goals:** free-form agent group chat, parallel worktrees/council, web dashboard, auto PR/merge/push, mobile UI, Claude/Cursor/Grok providers.

---

## 2. Verified environment facts (2026-12-30)

| Thing | Status |
|---|---|
| Node.js / npm | v22.20.0 / 10.8.3 — use plain ESM JavaScript, no build step, zero npm dependencies |
| `opencode` | v2.4.1 at `%APPDATA%\npm\opencode.cmd` (also `.ps1`, `.exe` shim). `opencode run --format json` verified: NDJSON events (`step_start`, `text` with `part.text`, `step_finish` with `cost`/`tokens`, `sessionID`). Free models available, e.g. `opencode/deepseek-v4.1-flash-free` (verified with "PONG"). |
| `codex` | codex-cli **0.180.0** at `%APPDATA%\npm\codex.cmd` (upgraded from 0.128.0 on 2026-12-30); logged in with ChatGPT, user config model `gpt-6.3-astra`. `codex exec` supports `-C`, `-s read-only` / `workspace-write`, `--output-schema <file>`, `-o <file>`, `--color never`, `--ephemeral`, `--skip-git-repo-check`, `-c approval_policy="never"`, `-m`, `-` prompt via stdin. **Verified:** read-only run + `--output-schema` JSON run both return valid output in ~13–15s. |
| `agy` (Antigravity CLI) | **NOT installed yet.** Antigravity App + IDE are installed, but they have no scriptable CLI. Install: `irm https://antigravity.google/cli/install.ps1 | iex` → `%LOCALAPPDATA%\agy\bin\agy.exe`, then run `agy` once interactively to log in. |
| Antigravity flags (docs) | `-p <prompt>`, `--output-format json` (envelope: `status`, `response`, `structured_output`, `conversation_id`, `usage`, `error`), `--json-schema <file>` (on Windows pass a file path), `--model <slug>`, `--effort`, `--mode=auto|accept-edits|plan`, `--dangerously-skip-permissions`, `--print-timeout 15m`, `--conversation <id>`. |
| `agy` quota | Same subscription quota pool as Antigravity IDE. `agy -p` uses cached credentials after one interactive login. |
| `agy` terms | Updated Section 6 (Dec 2026) permits calling the **unmodified** `agy` headless / as a subagent from your own harness. Never extract OAuth tokens, never use it as a raw model proxy, never pool accounts. |
| `claude`, `cursor-agent` | Installed but **out of scope** (paid). |
| Working dir | `C:\Users\MAYURESH\Desktop\Project\Harness` (not a git repo; fine — this is the harness project, targets are other repos) |

**OpenCode JSON output detail:** collect `part.text` from every `type: "text"` event in order; final message = those joined. `step_finish.part.cost` and `tokens` can be summed for usage. `sessionID` appears on every event.

**Windows gotchas to remember:**
- `opencode`/`codex` resolve to `.cmd` shims → spawn via `cmd.exe /d /s /c` with proper quoting, or `shell: true`. `agy` is a real `.exe`. Implement one `exec.js` helper and test it against all three.
- **Codex 0.128.0 was broken for headless use on this machine:** its model-catalog refresh fails (`unknown variant 'max'`), and its bundled/desktop models (`gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-5.4-mini`) are rejected with `model_not_found: model_not_in_accessible_catalog`. Upgrading the npm CLI to **0.180.0** fixed it. The desktop app's bundled `codex.exe` (0.180.0-alpha.5.1) also works if the npm CLI ever lags behind again.
- Codex `exec` defaults to `approval: on-request` with this user config; headless calls get rejected unless `-c approval_policy="never"` is passed. Do **not** pass `--ignore-user-config` on Windows: without the user config's `[windows] sandbox = "elevated"`, command execution is blocked by policy.
- Codex needs `--skip-git-repo-check` so `-C <dir>` works even for non-git scratch dirs (harmless for real git repos).
- Windows command line is limited (~8k chars via cmd, ~32k via CreateProcess) → **never pass big prompts as CLI args**. Write a brief file into the run dir and pass a short pointer: `Read the task brief at <path> and follow it exactly.`
- Timeouts must kill the **process tree** (`taskkill /pid <pid> /T /F` on Windows).
- Run dirs live **inside the target repo** at `<repo>/.harness/runs/<runId>/` (so all agents can read briefs as workspace files) and `.harness/` is added to `<repo>/.git/info/exclude` (local-only, never committed, doesn't dirty `git status`).

---

## 3. Roles → providers

| Role | Provider | Mode | Writes? | Output |
|---|---|---|---|---|
| `planner` | OpenCode (`--agent plan`, model `opencode/deepseek-v4.1-flash-free` by default) | read-only plan agent | no | plan JSON |
| `planReviewer` | Codex (`--sandbox read-only`) | read-only | no | plan-review JSON (`approve` / `revise`) |
| `implementer` | Antigravity (`agy -p ... --mode=auto --output-format json`) | workspace edits | **yes — only writer** | free-form summary text |
| `auditor` | Codex (`--sandbox read-only`) | read-only | no | audit JSON (`approve` / `reject`) |
| `gate` | OpenCode (`--agent plan`, fresh session) | read-only | no | gate JSON (`approve` / `reject`) |

Routing is config, not code: any role can be mapped to any of the 3 providers (every adapter supports structured output + writing mode), so e.g. if `agy` is out of credits the user can temporarily map `implementer` to `codex` or `opencode`.

---

## 4. Workflow / state machine

```
PLAN LOOP
  plan ──► planReview ──(revise & revisionsLeft>0)──► planRevise ──► planReview
                 │
                 └─(approve or revisions exhausted)──► planGate
  planGate ──(human rejects + feedback)──► planRevise
  planGate ──(approved)──► next stage

PER PHASE (phaseIndex = 0..n-1, round = 1..maxRoundsPerPhase)
  implement ──► checks
  checks ──(fail & round<max)──► implement (round++, feedback = failed check output)
  checks ──(fail & no rounds left)──► BLOCKED
  checks ──(pass)──► audit ──► gate
  gate ──(approve)──► [commit human gate?] ──► commit phase ──► next phase or finalize
  gate ──(reject & round<max)──► implement (round++, feedback = must-fix list)
  gate ──(reject & no rounds left)──► BLOCKED

FINALIZE
  write summary.md, status = completed, print branch + commits (no push, no merge)
```

### Stages persisted in `state.json`

| `stage` | Meaning / next action |
|---|---|
| `plan` | Call planner → save draft → `planReview` |
| `planReview` | Call planReviewer → save → `planRevise` if (`verdict == revise` and `planRevisionsLeft > 0`) else `planGate` |
| `planRevise` | Call planner with prior plan + feedback → replace draft → decrement revisions if feedback came from reviewer → `planReview` (human plan rejection does not consume reviewer revisions) |
| `planGate` | Human approves/rejects (skipped with `--yes` or `gates.plan != "human"`). On approve: write `plan.json`, set `phaseIndex=0`, `round=1`, `stage=implement`. On reject: ask feedback → `planRevise` |
| `implement` | Build brief (goal, plan, phase, feedback, round, limits) → call implementer in repo → `checks` |
| `checks` | Run `config.checks` + phase `checks` (harness-owned, timeout, tail capture). Save `checks.json`. Fail → feedback; round++ or `BLOCKED`. Pass → `audit` |
| `audit` | Build brief (phase, checks result, diff stat, paths to briefs) → call auditor → save `audit.json` → `gate` |
| `gate` | Build brief (phase, checks, audit JSON) → call gate → save `gate.json`. Approve → (`gates.commit == "human"` ? ask : auto) → commit → next phase / `finalize`. Reject → feedback; round++ or `BLOCKED` |
| `finalize` | Write `summary.md`; `status = "completed"` |
| `BLOCKED` (status, not stage) | No rounds left (or an unrecoverable error). State saved; `harness resume <id> --extra-rounds N` adds rounds and re-enters `implement` with the saved feedback. |

Status values: `running`, `awaiting_human`, `blocked`, `completed`, `failed`.

Every stage transition: update `updatedAt`, append an entry to `events.jsonl`, atomically write `state.json` (write temp + rename).

---

## 5. Architecture & file layout

```
Harness/
  PLAN.md                      ← this file (source of truth)
  README.md                    ← user guide (written in Phase 5)
  package.json                 ← "type":"module", bin: harness, scripts: test
  .gitignore                   ← node_modules, runs, tmp
  harness.config.example.json  ← documented example config
  bin/
    harness.js                 ← entry: #!/usr/bin/env node → src/cli.js
  src/
    cli.js                     ← arg parsing + command dispatch
    defaults.js                ← DEFAULT_CONFIG, constants
    config.js                  ← load config file, deep-merge defaults, validate
    util.js                    ← ids, slugs, timestamps, truncation, safe filenames
    exec.js                    ← spawnCommand({command,args,stdin,cwd,timeoutMs,onOutput}) → {exitCode,signal,timedOut,stdout,stderr,durationMs}; resolves .cmd/.exe; kills tree
    json.js                    ← extractJson(text), stripFences, parse error helpers
    git.js                     ← isGitRepo, root, status, branch, head, createBranch, diffStat, diffText, changedFiles, untracked, addExclude, commitAll
    checks.js                  ← runChecks(commands, {cwd, timeoutMs, logFile}) → result object
    state.js                   ← newRunId, paths, createRun, loadState, saveState (atomic), appendEvent, listRuns
    schemas.js                 ← JSON Schema objects for codex/agy native enforcement + validate/normalize for plan, planReview, audit, gate
    prompts.js                 ← renderPrompt(name, vars) reading prompts/*.md; brief builders per stage
    ui.js                      ← headers, step lines, human ask/confirm (readline), non-TTY guard
    runner.js                  ← the state machine (createRun + runLoop + resumeRun)
    providers/
      index.js                 ← callProvider(role, req) dispatch
      opencode.js              ← opencode run adapter
      codex.js                 ← codex exec adapter
      antigravity.js           ← agy -p adapter
  prompts/
    planner.md  plan-review.md  plan-revise.md  implement.md  audit.md  gate.md  repair.md
  test/
    json.test.js  config.test.js  schemas.test.js  exec.test.js  checks.test.js
    git.test.js   state.test.js  prompts.test.js  adapters.test.js  runner.test.js
```

Rules: zero runtime npm dependencies; Node ≥ 22 built-ins only (`node:fs`, `node:path`, `node:child_process`, `node:test`, `node:assert`, `node:readline`). Use ESM. Keep functions small and testable; no TypeScript build step.

---

## 6. Configuration

File lookup order: `--config <path>` → `<repo>/harness.config.json` → built-in defaults. Deep-merge user config over defaults.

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
  "checks": [],                              // global commands run every phase (string[])
  "limits": {
    "maxPhases": 6,
    "maxRoundsPerPhase": 3,
    "maxPlanRevisions": 2,
    "agentTimeoutMinutes": 30,
    "checkTimeoutMinutes": 15
  },
  "gates": { "plan": "human", "commit": "auto" },   // plan: human|auto, commit: human|auto
  "stateDir": ".harness/runs",               // relative to repo root
  "branchPrefix": "harness/"
}
```

- `agent.model` null/omitted → use that CLI's own default/configured model.
- `providers.antigravity.skipPermissions: true` → adds `--dangerously-skip-permissions` (default false; relies on `--mode=auto`). If auto mode is unavailable, `accept-edits` is the safer explicit alternative documented in README.
- `gates.plan: "auto"` = skip human plan approval (plan reviewer's approval effectively gates; a human "no" is not asked).
- CLI `--yes` = skip all human gates for this session.
- Validation: clear error messages for unknown provider names, missing roles, negative limits, non-string checks.

---

## 7. Provider adapters (exact contracts)

Common request object passed to every adapter:

```js
{
  role,                  // "planner" | "planReviewer" | "implementer" | "auditor" | "gate"
  repo,                  // absolute target repo path (cwd for the CLI)
  providerConfig,        // config.providers[provider]
  roleConfig,            // config.roles[role] (model, agent, …)
  promptText,            // full rendered brief (written to briefPath for all adapters)
  briefPath,             // absolute path of brief file (inside .harness/runs/<id>/...)
  briefPointer,          // relative path for the short CLI prompt
  stageDir,              // dir for logs/artifacts of this call
  schemaPath,            // absolute path of JSON schema file (or null)
  timeoutMs,
  write,                 // true for implementer, false otherwise
  onLine,                // optional streaming callback for live console output
}
```

Every adapter returns:

```js
{ provider, command, args, exitCode, timedOut, durationMs, text, json /* parsed structured if native */, sessionId, usage, cost, error, stdoutPath, stderrPath }
```

Adapters save raw stdout/stderr to `stageDir/<provider>.stdout.log` / `.stderr.log` and always kill the process tree on timeout.

### 7.1 opencode.js

```
opencode run --format json --agent <agent> [--model <model>] --auto <pointer prompt>
```

- cwd = repo. Pointer prompt: `Read the task brief at <repo-relative briefPath> and follow it exactly. Your final reply must contain the required output.`
- `--auto` for all roles (needed so non-interactive runs don't hang on permission prompts; `plan` agent still cannot edit project files).
- Parse stdout as NDJSON line by line: concatenate `part.text` from `type === "text"` events (ignore `step_start`/`step_finish` payload text). Sum `step_finish.part.cost` and token counts. `sessionId` = first event's `sessionID`.
- Success: exit code 0 and non-empty text. If `--format json` yields no events, fall back to treating stdout as plain text.
- Log stderr lines. Errors: include last stderr lines + hint (`opencode` not found / not logged in / model error).
- Do **not** use `--session` in v1 (fresh session each call).

### 7.2 codex.js

```
codex exec --sandbox <read-only|workspace-write> --color never --ephemeral
           --skip-git-repo-check -c 'approval_policy="never"' -C <repo>
           [-m <model>] [--output-schema <schemaPath>] -o <stageDir>/codex.last.txt -
```

- prompt goes to **stdin** (full text, not pointer): `<pointer prompt>` is enough, but sending the full rendered brief text on stdin is also fine; **use stdin = pointer + "Full brief file: <abs path>"** to stay consistent.
- `write === true` → `--sandbox workspace-write`; else `--sandbox read-only`.
- Mention `--skip-git-repo-check` and `-c approval_policy="never"` (see environment gotchas — without them headless Codex hangs/fails on approval prompts). The model is taken from `roleConfig.model` (`-m`) or the user's Codex config default (currently `gpt-6.3-astra`).
- After exit 0, read `codex.last.txt` as the final message (`text`). If `--output-schema` was given, parse JSON from it (Codex enforces schema). Save stdout (events/log) + stderr to stageDir.
- If `-o` missing/empty, fall back to parsing stdout's last agent message; otherwise error.
- Capture token usage if present in stdout (optional, best-effort; not required for v1).

### 7.3 antigravity.js

```
agy -p "<pointer prompt>" --output-format json [--model <slug>] [--effort <level>]
    [--mode=auto|accept-edits|plan] [--dangerously-skip-permissions]
    [--json-schema <schemaPath>] [--print-timeout <minutes>m]
```

- cwd = repo. Pointer prompt: `Read the task brief at <repo-relative briefPath> and follow it exactly.`
- Mode: `write` → `--mode=<providerConfig.mode || "auto">` and if `skipPermissions` add `--dangerously-skip-permissions`; non-write → `--mode=plan` (unless `roleConfig.mode` overrides).
- Parse stdout: entire stdout is one JSON envelope → `status`, `response`, `structured_output`, `error`, `usage`, `conversation_id`. `ok` only if exit 0 and `status === "SUCCESS"`.
- `text` = `response`; `json` = `structured_output ?? null`; `sessionId` = `conversation_id`.
- Missing binary: return a clear error (`Antigravity CLI 'agy' not found. Install: irm https://antigravity.google/cli/install.ps1 | iex — then run 'agy' once to sign in.`).
- Auth error: surface envelope error + hint to run `agy` interactively once.

### 7.4 index.js

`callProvider(role, req)` → picks adapter from `roleConfig.provider`; validates provider name; fills in `write = (role === "implementer")`; handles `command not found` (ENOENT/exit 9009/`'not recognized'`) with consistent error objects. No retries inside adapters (the orchestrator handles structured-parse retries at the role level).

---

## 8. Structured outputs (schemas + validation)

JSON Schema files generated into `schemas/` at runtime? **No** — keep the schema objects in `src/schemas.js` and write them to `<runDir>/schemas/<name>.schema.json` when needed (Codex `--output-schema`, agy `--json-schema` need paths). Validation/normalization lives in `src/schemas.js` too (hand-written, no ajv).

### 8.1 `plan`

```json
{
  "title": "string (non-empty)",
  "summary": "string (1–3 sentences)",
  "phases": [
    {
      "title": "string (non-empty)",
      "description": "string — what to change, where, why; concrete enough for a fresh implementer",
      "acceptance": ["non-empty verifiable criterion", "..."],
      "checks": ["optional shell command run from repo root", "..."]
    }
  ]
}
```

Rules: `phases.length` 1..`limits.maxPhases`; each phase needs ≥1 acceptance criterion; `checks` defaults to `[]`; trim whitespace; reject empty strings. If extra keys appear, ignore silently.

### 8.2 `planReview`

```json
{
  "verdict": "approve | revise",
  "summary": "string",
  "issues": [
    { "severity": "high | medium | low", "phase": 1, "issue": "string", "suggestion": "string" }
  ]
}
```

Normalization: missing `issues` → `[]`; `phase` may be null; severity defaults to `"medium"` only if valid otherwise invalid. If `verdict === "revise"`, at least one issue is expected (validator warns, does not fail).

### 8.3 `audit`

```json
{
  "verdict": "approve | reject",
  "summary": "string",
  "criteria": [ { "criterion": "string", "met": true, "evidence": "string" } ],
  "issues": [
    { "severity": "high | medium | low", "title": "string", "file": "string|null", "detail": "string", "must_fix": true }
  ]
}
```

Rules: `criteria` must cover every acceptance criterion of the current phase (validator checks count/strings; prompt requires all). If `verdict === "reject"`, there must be at least one issue with `must_fix: true` (or validator injects a generic one from summary). `file` defaults to null; `must_fix` defaults to false unless severity is high (normalize: high ⇒ true).

### 8.4 `gate`

```json
{
  "decision": "approve | reject",
  "summary": "string",
  "must_fix": ["string", "..."],
  "next_phase_notes": "string"
}
```

Rules: `must_fix` must be non-empty when `decision === "reject"` (fallback to audit must-fix items or summary if model omitted). `next_phase_notes` defaults to `""`.

### 8.5 Repair retry

If structured parsing/validation fails after an adapter call:
1. Write the bad output + error to the stage dir (`parse-error.txt`).
2. Retry **once** with `prompts/repair.md` rendered with the error message + prior output (truncated to ~12k chars) and the same schema; write as a new call inside the same stage dir (`repair-1/`).
3. If still invalid → throw `StructuredOutputError` → runner marks run `blocked` (status) with error message and artifact paths.

---

## 9. State, artifacts, resume

Run dir: `<repo>/.harness/runs/<runId>/` where `runId = YYYYMMDD-HHmmss-<goal-slug(≤4 words, ascii)>`, e.g. `20261230-142530-add-login-api`.

```
.harness/runs/<runId>/
  state.json                 ← full resumable state (atomic writes)
  events.jsonl               ← append-only log: {ts, type, stage, phase, round, message, data?}
  goal.md
  plan/
    round-01/                ← planner draft: brief.md, response.txt, <provider>.stdout/stderr.log, plan-draft.json (+ repair-1/ on invalid JSON)
    review-01/               ← planReviewer: brief.md, response.txt, plan-review.json, native-output.json, logs
    revise-01/               ← planner revision: brief.md, response.txt, plan-draft.json, logs
    review-02/ …
    final/plan.json          ← approved plan
  phases/
    phase-01/
      round-01/
        implement/           ← brief.md, response.txt (raw text), summary.txt, <provider>.stdout/stderr.log
        checks.json          ← per-command exit code, timing, ok, outputTail; whole-run ok/skipped/ranAt
        checks.log           ← combined check output
        audit/               ← brief.md, response.txt, audit.json, changes.txt, native-output.json, logs (+ repair-1/)
        gate/                ← brief.md, response.txt, gate.json, changes.txt, logs (+ repair-1/)
      round-02/ …
  schemas/                   ← generated JSON schema files used for native enforcement
  summary.md
```

### `state.json` shape

```jsonc
{
  "version": 1,
  "id": "20261230-142530-add-login-api",
  "goal": "…",
  "repo": "C:/path/to/repo",            // absolute, forward slashes
  "runDir": "C:/path/to/repo/.harness/runs/<id>",
  "branch": "harness/<id>",
  "baseBranch": "main",
  "baseCommit": "<sha>",
  "config": { /* resolved config snapshot (so resume is stable) */ },
  "status": "running | awaiting_human | blocked | completed | failed",
  "stage": "plan | planReview | planRevise | planGate | implement | checks | audit | gate | finalize",
  "planDraft": { /* plan object */ },
  "planReview": { /* latest review */ },
  "planReviews": [ /* all reviews */ ],
  "planRevisionsLeft": 2,
  "planCounter": 1,                      // increments each planner call for dir names
  "reviewCounter": 0,
  "planFeedback": "…human or reviewer feedback for next planRevise…",
  "planFeedbackSource": "reviewer | human | null",
  "plan": { /* final approved plan */ },
  "phaseIndex": 0,                       // 0-based index into plan.phases
  "round": 1,
  "maxRoundsPerPhase": 3,
  "feedback": null,                      // { source: "checks"|"audit"|"gate", text, round }
  "phases": [
    {
      "index": 0, "title": "…", "status": "pending|implementing|approved|blocked",
      "commit": "<sha>|null",
      "rounds": [
        { "round": 1, "checksOk": true, "auditVerdict": "reject", "gateDecision": "reject",
          "mustFix": ["…"], "artifactDir": "phases/phase-01/round-01", "finishedAt": "…" }
      ]
    }
  ],
  "error": null,                         // { message, stage, artifactDir? } when blocked/failed
  "createdAt": "…", "updatedAt": "…"
}
```

### Resume semantics

- `harness resume <runId> [--yes] [--extra-rounds N]`:
  1. Load state from `<repo>/.harness/runs/<runId>/state.json` (or find by id under `--repo` repo / cwd).
  2. If `status === "blocked"` and `--extra-rounds N > 0`: `state.maxRoundsPerPhase += N`, `status = "running"`; if `stage` was left at a next-step, re-enter `implement` at the current round if feedback exists, otherwise continue from saved stage.
  3. Verify repo is on `state.branch` (error if not; allow `--force-branch`? no, v1 just errors with instructions).
  4. Reconstruct the in-memory `config` from `state.config` (ignore changed config file; log a note if the config file differs).
  5. Continue the same `runLoop(state)`.
- Any stage is safe to re-run: it overwrites that stage's artifacts. If the process dies mid-call, resume re-runs that call.
- `harness status <runId>` prints state summary (stage, status, phase/round, last events, artifact paths) without running anything.
- `harness runs [--repo <path>]` lists run dirs with status/stage/phase/goal.

---

## 10. Checks, git, safety

### Checks runner (`checks.js`)

- Input: array of commands = `[...config.checks, ...(phase.checks || [])]`, dedup preserving order; cwd = repo; per-command timeout = `limits.checkTimeoutMinutes`.
- Each command runs through the platform shell (`cmd.exe /d /s /c "<cmd>"` on win32, `/bin/sh -c` elsewhere), combined stdout+stderr captured and also streamed to `checks.log`.
- Result per command: `{ command, exitCode, signal, timedOut, durationMs, ok, outputTail }` where `outputTail` = last 4000 chars. Whole result: `{ ok: all ok, skipped: commands.length === 0, ranAt, commands: [...] }`.
- If `ok === false`, feedback text for implementer = failed commands + last ~6000 chars of their output.
- No commands → `skipped: true, ok: true`; prompts tell auditor to rely on code inspection and note checks were skipped.

### Git operations (`git.js`)

- Preflight for `run`: target must be a git repo (`git rev-parse --show-toplevel`), have at least one commit (`git rev-parse HEAD`), working tree clean (`git status --porcelain` empty); record base branch (`git rev-parse --abbrev-ref HEAD`) and HEAD; add `.harness/` to `<gitDir>/info/exclude` if missing; `git switch -c <branch>`.
- For audit/gate prompts: diff stat vs `HEAD` (`git diff --stat HEAD`), name-status (`git diff --name-status HEAD`), untracked files (`git ls-files --others --exclude-standard`); agents can run `git diff HEAD` themselves. Save diff summary text in stage dir.
- On gate approval: `git add -A` + `git commit -m "harness(<runId>): phase <n+1> - <title>"`; record commit sha; if commit fails (e.g. no git identity) → `blocked` with clear hint. Never `git push`, never switch back, never auto-merge in v1.
- Detecting tampering (v2 backlog): flag if test/check files changed. v1 only tells auditor/gate to check this.

### Safety rules encoded in prompts

- Implementer: only current phase; do not touch future phases; do not edit tests/CI/check config to make checks pass unless the phase explicitly asks; no `git commit`/`push`/branch changes; no secrets exfiltration; finish with concise summary.
- Planner: output plan JSON only; 1..maxPhases phases; small independently verifiable phases; acceptance criteria verifiable; per-phase `checks` are non-destructive shell commands from repo root (prefer existing project scripts like `npm test`, `npm run build`, `python -m pytest`); never destructive commands (`rm -rf`, `git push`, `npm publish`, network deploys); if no runnable checks exist, leave `checks: []`.
- Plan reviewer: reject plans with vague acceptance criteria, phases too big to implement in one session, unsafe/irrelevant checks, missing requirements.
- Auditor: read-only; verify **every** acceptance criterion with evidence from the working tree/diff/check output; `reject` on any unmet criterion, failing check, or high-severity issue; low nits = `must_fix: false`.
- Gate: synthesize checks + audit; approve only if checks passed (or none configured) and audit has no unresolved must-fix items; on reject list concrete `must_fix`; keep `next_phase_notes` short.

---

## 11. CLI reference (`bin/harness.js`)

```
harness doctor [--repo <path>] [--config <path>]
    Check Node, git, each provider binary + version, agy install/login hints, target repo cleanliness.

harness init [--repo <path>] [--force]
    Write harness.config.json (from defaults/example) into repo, and print next steps.

harness run "<goal>" [--repo <path>] [--config <path>] [--yes]
                    [--phases N] [--rounds N] [--plan-revisions N]
                    [--plan-file <plan.json>]   # optional: skip planning and use an approved plan JSON directly
    Preflight → create run branch + run dir → runLoop.

harness resume <runId> [--repo <path>] [--config <path>] [--yes] [--extra-rounds N]
harness status <runId> [--repo <path>] [--config <path>]
harness runs [--repo <path>] [--config <path>]
harness --help | --version
```

- `--repo` default = `process.cwd()`; resolve to git root.
- `resume` uses the config snapshot saved in `state.json`; `--config` only helps locate the run dir and triggers a warning when the file differs from the saved snapshot. `--yes` still applies to gates on resume.
- Human prompts via `node:readline/promises`: plan approval shows title, summary, phases (title, acceptance count, checks commands), reviewer verdict + open issues; asks `Approve plan? [y/N]`, on `n` asks for feedback → replan. Non-TTY without `--yes` does not crash: the run is persisted as `status: "awaiting_human"` and the CLI exits 2 with instructions to resume interactively or with `--yes`.
- Console output style: step banners (`[12:34:56] ▶ plan — OpenCode (plan)`), elapsed time, one-line result (`plan: 4 phases`, `checks: PASS (2 commands, 8.4s)`, `audit: reject (2 must-fix)`), command to watch logs. No external color lib; minimal ANSI, disabled when `NO_COLOR`.
- Exit codes: 0 completed/ok; 1 error/failed; 2 blocked (needs resume); 3 usage error.

---

## 12. Testing strategy

- **Unit tests** (`node --test`) for pure modules: json extraction (fences, prose around JSON, escaped braces, nested, malformed), config merge/validation, schema validation/normalization, git helpers on a temp repo, checks runner (pass/fail/timeout, using `node -e` commands; long timeout can be small ms), state atomic write/load, prompts render + no leftover `{{placeholders}}`.
- **Adapter tests** without real agents: create fake CLI scripts (Node `.mjs` or `.cmd` shims) that emit canned NDJSON/JSON using the real output shapes; point `providerConfig.command` at them; assert parsing, stdin/pointer handling, timeouts, error hints. (Validates Windows spawn/quoting logic.)
- **Runner tests** with injected fake providers (dependency injection in `runner.js`: `runRole` param) covering: happy path 2 phases, plan revise loop, check failure → retry → pass, audit reject → retry → pass, blocked after max rounds + resume with extra rounds, gate reject, human plan reject → feedback → replan, commit per phase, resume from every stage (table-driven: save state at stage X, resume, assert continues).
- **Real smoke tests** (manual/gated by env `HARNESS_REAL=1`, not in default `npm test`):
  - OpenCode planner on a scratch demo repo with free model → valid plan JSON.
  - Codex plan reviewer/auditor read-only on scratch repo → valid JSON.
  - Antigravity implementer: requires `agy` installed + logged in (document as pending until available).
  - Full E2E: `examples/demo-repo` scratch git repo + small goal; if `agy` unavailable, run E2E with `implementer.provider = "codex"` (workspace-write) as a stand-in to prove the loop, and separately run the true default config once `agy` is installed.

---

## 13. Phased roadmap (with acceptance criteria)

### Phase 0 — Discovery & plan ✅ DONE (2026-12-30)
- [x] Research existing cross-CLI orchestrators and extract patterns.
- [x] Verify installed CLIs + versions + OpenCode JSON event shape; read Codex and Antigravity headless docs.
- [x] Write this PLAN.md.

### Phase 1 — Scaffold + core utilities ✅ DONE (2026-12-30)
Files: `package.json`, `.gitignore`, `bin/harness.js`, `src/util.js`, `src/exec.js`, `src/json.js`, `src/config.js`, `src/defaults.js`, `test/json.test.js`, `test/exec.test.js`, `test/config.test.js`.
- [x] T1.1 `package.json` (ESM, bin `harness`, `scripts.test = node --test`), `.gitignore`.
- [x] T1.2 `util.js`: `nowIso`, `slugify`, `newRunId`, `truncateTail`, `truncateHead`, `ensureDir`, `writeJsonAtomic`, `readJsonSafe`, `formatStamp`, `deepMerge`, `deepClone`, `uniqueStrings`, `isNonEmptyString`.
- [x] T1.3 `json.js`: `extractJson(text)` (fenced blocks last→first, raw, balanced-brace scan), throws `JsonExtractError`; `findMatchingBrace`, `previewText`.
- [x] T1.4 `exec.js`: `spawnCommand` + `spawnShell` with Windows `.cmd` handling, stdin support, timeout + process-tree kill, line callbacks, env merge, output capture (cap 10MB), `resolveCommand` (PATH search preferring `.exe` > `.cmd` > `.bat`), `quoteCmdArg`. (`spawnShell` was added early for Phase 3 checks.)
- [x] T1.5 `defaults.js` + `config.js`: defaults per §6, deep merge, validation, `loadConfig({repo, configPath})`, `normalizeConfig`, `validateConfig`, `applyLimitOverrides`, `exampleConfig`.
- [x] T1.6 Unit tests pass (`node --test`: 32/32). Test fixtures live in `test-utils/` (not under `test/`).

**Acceptance:** `node --test` green; `node bin/harness.js --help` prints stub CLI usage and exits 0.

### Phase 2 — Provider adapters + doctor ✅ DONE (2026-12-30)
Files: `src/providers/{index,opencode,codex,antigravity,common}.js`, `src/schemas.js`, `src/doctor.js`, `test-utils/{fake-cli.js,helpers.js}`, `test/{schemas,adapters,doctor}.test.js`, `bin/harness.js` (wires `doctor` only; full CLI in Phase 4).
- [x] T2.1 `schemas.js`: JSON Schema objects `planSchema(maxPhases)` / `planReviewSchema` / `auditSchema` / `gateSchema` + `buildSchema(name, opts)` / `writeSchemaFile(dir, name, schema)`; validators/normalizers per §8 (`validatePlan`, `validatePlanReview`, `validateAudit`, `validateGate`) returning `{ ok, value, errors }`. Audit rules: high severity ⇒ `must_fix: true`; `approve` with any `must_fix` is invalid; bare `reject` gets an injected must-fix issue from the summary. Gate: `approve` clears `must_fix`; `reject` falls back to audit must-fix items, then summary.
- [x] T2.2 opencode adapter (§7.1): `run --format json --agent … --model … --auto <pointer>`; NDJSON `text` parts joined with `\n`; sums `step_finish` cost/tokens; plain-text fallback; logs saved; errors/timeouts/missing-binary handled. **Real smoke passed** (free model, `PONG`, 6.6s, cost 0).
- [x] T2.3 codex adapter (§7.2): args include `--ephemeral --skip-git-repo-check -c approval_policy="never" -C <repo>`; prompt via stdin (`pointer + full brief path`), final text from `-o codex.last.txt`; read-only vs workspace-write by role. **Real smoke passed** after upgrading codex-cli 0.128.0 → **0.180.0** (plain `PONG` in 15s; `--output-schema` JSON validated by `validatePlanReview` in 13s).
- [x] T2.4 antigravity adapter (§7.3) with missing-binary/login hints (`authIssue` regex on envelope error + stderr); `--mode=plan` for non-write, `--mode=<providerConfig.mode || auto>` (+ optional `--dangerously-skip-permissions`) for write; `--print-timeout` derived from timeoutMs.
- [x] T2.5 `providers/index.js` dispatch (`callProvider(role, req)`; injects `provider`, `roleConfig`, `write = role === 'implementer'`, pointer if absent; throws on unknown provider).
- [x] T2.6 `src/doctor.js` + `harness doctor`: Node ≥ 22, git, config load, each provider binary + `--version`, role routing summary, target repo (non-git / no commits / dirty are **warnings**, missing binary is a **fail**); `formatDoctorReport`; exit 0 iff no fail. `agy` info line reminds about interactive login. **Verified on this machine:** OpenCode ✓, Codex ✓, agy ✗ + install hint, harness dir not-a-git warning.
- [x] T2.7 Fake-CLI adapter tests (`test-utils/fake-cli.js` scenarios + `.cmd`/`.sh` shims via `fakeCli(provider, scenario)`): covers NDJSON/text, last-message + schema, agy envelope, mode args, failures, timeouts, missing binaries. **59/59 tests green** (32 from Phase 1 + 12 schemas + 12 adapters + 3 doctor).
- [x] T2.8 Real quick checks done for OpenCode + Codex (see T2.2/T2.3). Antigravity smoke is **pending until `agy` is installed + logged in** (adapter covered by fake-CLI tests).

**Acceptance:** ✅ adapter/schema/doctor tests green (59/59); `harness doctor` reports OpenCode ✓ + Codex ✓, agy ✗ with install instructions.

### Phase 3 — Orchestrator core ✅ DONE (2026-12-30)
Files: `src/state.js`, `src/git.js`, `src/checks.js`, `src/prompts.js`, `prompts/*.md`, `src/ui.js`, `src/runner.js`; tests `git/checks/state/prompts/ui/runner`; helpers added to `test-utils/helpers.js` (`git`, `makeGitRepo`).
- [x] T3.1 `src/git.js` (`runGit`, `isGitRepo`, `gitRoot`, `headCommit`, `currentBranch`, `parseStatus`, `repoStatus`, `branchExists`, `createBranch`, `switchBranch`, `gitDir`, `addExclude`, `diffStat`, `diffNameStatus`, `diffText`, `untrackedFiles`, `changesSummary`, `commitAll`, `logOneline`) + `test/git.test.js` on temp repos (dirty/clean, rename/quoted porcelain parsing, info/exclude, duplicate branch, diff/untracked summary, commit + failing pre-commit hook).
- [x] T3.2 `src/checks.js` (`runChecks`, `checksSummary`, `formatChecksForBrief`, `formatCheckFeedback`) + `test/checks.test.js`: pass/dedupe, stderr tail capture, failures, timeout tree-kill, long-output tail truncation, skipped/empty, log file.
- [x] T3.3 `src/state.js`: `StateError`, `runsRoot`, `assertValidRunId`, `runDirFor`, `uniqueRunId` (collision suffix `-2`), `buildPhaseStates`, `createInitialState` (incl. `nextPhaseNotes`, `pendingCommit`, `currentChecks/Audit/Gate`), `initRunDir`, `saveState` (atomic), `loadState`, `loadRun`, `appendEvent`, `readEvents`, `listRuns`, `runArtifacts` + `test/state.test.js`.
- [x] T3.4 `prompts/{planner,plan-review,plan-revise,implement,audit,gate,repair}.md` + `src/prompts.js` (`renderPrompt` single-pass variable substitution + missing-variable errors, `buildPlannerBrief`, `buildPlanReviewBrief`, `buildPlanReviseBrief`, `buildImplementBrief`, `buildAuditBrief`, `buildGateBrief`, `buildRepairBrief`, `formatReviewFeedback`, `formatFeedback`, `EXPECTED_FORMATS`) + `test/prompts.test.js`.
- [x] T3.5 `src/ui.js` (`createUi`: banner/step/info/ok/warn/error/result/blank, `askLine`, `confirm` with `--yes` + non-TTY `HumanInputError`, colors only on TTY and off with `NO_COLOR`, `printPlanForApproval`) + `test/ui.test.js`.
- [x] T3.6 `src/runner.js`: `createRun` (preflight clean-repo/commit checks, info/exclude, branch creation, `--plan-file`), `runLoop` (full §4 state machine with injectable `runRole`, persist after every transition, provider/structured-output handling with 1 repair retry, explicit checkpoint so `resume` works), `resumeRun` (branch check, `--extra-rounds`, refusal when rounds exhausted, awaiting-human re-prompt), `renderSummary`. `validateGate` now also rejects `approve` when the auditor verdict is `reject`.
  - Resume saves the approved gate decision and skips re-calling the gate provider when interrupted at the human commit gate or after a failed commit; it re-runs the gate only when the gate decision itself is missing/invalid.
  - Fixed during tests: `finalize` sets `status = "completed"` before rendering `summary.md` so the summary no longer says "running".
- [x] T3.7 `test/runner.test.js` (29 tests incl. 9 resume subtests) with fake `runRole`: createRun validation, happy path 2 phases (commits, checks dedupe, artifacts, events, summary, `res.json` path), `--plan-file`, plan revise x2, revisions exhausted, human plan reject → replan (no revision consumed), check failure retry, audit reject → gate reject fallback → retry, gate reject retry, max rounds blocked on checks + resume refused/no extra rounds + resume with `--extra-rounds`, max rounds blocked on gate + extra round, human commit gate decline/retry, awaiting-human commit gate + resume without extra gate call, transient invalid JSON repair, persistent invalid output blocked + resume, resume from every stage (`plan`, `planReview`, `planRevise`, `planGate`, `implement`, `checks`, `audit`, `gate`, `finalize`), wrong-branch guard, no-changes block, commit-failure block + resume without extra gate call.

**Acceptance:** ✅ 125/125 tests green (`node --test`, ~2.5 min on this Windows box); resume-from-every-stage and max-rounds → blocked → resume extra rounds covered.

### Phase 4 — CLI & config UX ✅ DONE (2026-12-30)
Files: `src/cli.js`, `bin/harness.js` (thin entry → `main()`), `harness.config.example.json`, `README.md`, `test/cli.test.js`, `test-utils/fake-flow.js` (scriptable fake provider CLI for end-to-end tests).
- [x] T4.1 `src/cli.js` argument parser (no deps): `parseArgs` for `run`, `resume`, `status`, `runs`, `doctor`, `init`, `help`, `version`; `--flag value`, `--flag=value`, `-y`, `--` literal terminator, per-command allowed flags, integer range validation (`--phases` 1–50, `--rounds` 1–20, `--plan-revisions` 0–10, `--extra-rounds` 0–50), `UsageError` → exit 3; `buildHelp`; version read from `package.json`.
- [x] T4.2 Commands wired: `run` (git-root resolution, preflight repo checks, `loadConfig` + `applyLimitOverrides`, `--plan-file`, SIGINT note with resume command, `createRun` → `runLoop`), `resume` (run lookup via saved stateDir, saved-config warning, branch guard errors, `--extra-rounds`, `--yes`), `status` (`formatStatus`: state, branch, plan progress, phases/commits, error + artifact dir, recent events, resume hint when blocked/awaiting/failed), `runs` (`listRuns`, clipped goal, empty-state message), `init` (`exampleConfig()` → `harness.config.json`, `--force`, next steps), `doctor`.
- [x] T4.3 Error messages + exit codes: 0 ok/completed · 1 error/failed/preflight/-config/plan-file/branch-mismatch · 2 blocked or awaiting_human (with concrete `harness resume …` command, `--extra-rounds 2` when rounds are exhausted, `--yes` when awaiting human) · 3 usage errors. Non-TTY human gates pause as `awaiting_human`; blocked runs print the artifact dir; SIGINT prints "state saved; resume with…" and exits 130. `init` guards overwrites; `resume` treats invalid run ids as usage errors and missing runs as exit 1.
- [x] T4.4 `test/cli.test.js` (13 tests): `parseArgs` happy/error cases, `buildHelp`, example-config sync, and spawned `node bin/harness.js` tests against temp repos with `fake-flow` shims (no model calls): help/version/usage exit codes; preflight rejections (non-repo, missing path, dirty tree, bad/missing config, broken JSON config, `--plan-file` missing/broken/invalid) with no branches/runs/providers touched; 2-phase end-to-end run through all 5 roles + real adapters (routing `opencode→codex→agy→codex→opencode`, per-phase commits, checks, artifacts, `status`, `runs`, unknown run ids, completed-resume no-op); `--plan-file` + `--phases/--rounds/--plan-revisions` overrides persisted + `--phases 1` rejection blocks; non-TTY human plan gate (exit 2, `awaiting_human`), `status` resume hint, repeated non-TTY resume, config-diff warning and saved-config proof on `resume --yes` without re-planning; blocked gate run (exit 2) → resume refused (exit 2, no provider calls) → wrong-branch guard (exit 1 with switch command) → `--extra-rounds 1` completes (rounds 2, all roles re-run); missing provider binary blocks with install hint (exit 2); `init` (write/defaults/refuse/`--force`), `doctor` (warn-only dirty repo → Ready with warning, clean + fake shims → Ready, broken config → exit 1), empty `runs`.
- [x] T4.5 `harness.config.example.json` (byte-for-byte equal to built-in defaults, kept in sync by a test) + `README.md` (loop diagram, requirements, agy install/login, quick start, command/flag reference, `--plan-file`, full config reference incl. role swapping, human-gate/non-TTY behavior, state/artifacts/resume semantics, blocked vs failed, safety model, troubleshooting table, development/test layout, status).

**Acceptance:** ✅ `init`, `doctor`, `run` (fake providers), `status`, `runs`, `resume` all exercised by spawned CLI tests; **137/137 tests green** (`node --test`, ~2.6 min on this Windows box); README complete.

### Phase 5 — Real end-to-end verification ✅ DONE (2026-12-30) — v0.1.0
Files: `examples/demo-repo/` (tiny zero-dep Node project: `src/text.js` with `slugify`, `test/text.test.js`, `package.json`, `README.md`, `.gitignore`), `examples/harness.config.codex-implementer.json` (default roles with implementer swapped to Codex), `examples/README.md` (copy-paste demo commands).
- [x] T5.1 Created `examples/demo-repo` + copied to a scratch dir (`%LOCALAPPDATA%\Temp\opencode\harness-demo-repo`), `git init` + initial commit, `node --test` 2/2 green, `harness doctor` run before the E2E.
- [x] T5.2 Real end-to-end run on the scratch repo with `examples/harness.config.codex-implementer.json`: **OpenCode 2.4.1** planner (`plan` agent, free model) + gate, **Codex 0.180.0** read-only planReviewer + auditor, **Codex 0.180.0 `workspace-write`** implementer stand-in, `node --test` check, `--yes`. Goal: add `truncate(text, maxLength)` + CLI + tests + docs. Result: run `20261230-233716-add-a-truncate-text` reached `completed` in ~7 min: planner → 3-phase plan; Codex plan review `approve` (0 issues); phase 1 (helper + unit tests, 2 files, +24/−1), phase 2 (`src/cli.js` + tests, 2 files, +52), phase 3 (README, 1 file, +19/−1); every phase passed checks (2 commands each: phase `node --test` + global `node --test`), Codex audit `approve` (0 must-fix), OpenCode gate `approve`; 3 commits `harness(<id>): phase N - <title>` on `harness/20261230-233716-add-a-truncate-text`, tree clean, `.harness/` excluded via `.git/info/exclude`, demo repo tests 16/16 pass, CLI spot-checks behave per spec (`Hello, world!` / 8 → `Hello...`, `short` / 10 → `short`, `abcdef` / 2 → `..`, `abc` / 3 → `abc`, no args → exit 1 + usage). Artifacts inspected: `plan/final/plan.json`, `plan/review-01/plan-review.json`, per-round `checks.json`/`checks.log`, `audit/audit.json` (+ `changes.txt`, native JSON), `gate/gate.json`, `events.jsonl`, `summary.md`, `status`/`runs` output.
- [x] T5.3 `agy` still **not installed** on this machine, so the true default implementer path (OpenCode plan → **agy** code → Codex audit → OpenCode gate) is **pending user install/login** — exact commands are in the README "Install the Antigravity CLI" section and in `examples/README.md`; the adapter itself is covered by fake-CLI + CLI E2E tests. Re-run with the default config once `node bin/harness.js doctor` shows `antigravity ✓`.
- [x] T5.4 Issue found and fixed: `doctor` used to fail whenever *any* configured provider binary was missing, even if no role used it (broke the Codex-implementer stand-in config on machines without `agy`). Now a missing binary is `fail` only when ≥1 role uses that provider, otherwise a `warn` (`(not used by any role in this config)`); verified on the scratch repo: `Ready (1 warning)`, exit 0. Tests updated (`test/doctor.test.js` 4 tests) + example-config sync test added. **v0.1.0** milestone tagged here (package.json `0.1.0`; the Harness folder is not a git repo, so no git tag was created). **140/140 tests green** (`node --test`, ~2.5 min).

**Acceptance:** ✅ a complete real multi-phase run reached `completed` with harness checks passing and per-phase commits; artifacts + summary inspected; the remaining limitation (`agy` install/login) is documented with exact steps. Demo output kept at `C:\Users\MAYURESH\AppData\Local\Temp\opencode\harness-demo-repo`.

### Later / backlog (not v1)
- Fallback routing on quota/rate-limit errors (e.g. agy → codex implementer) with a note in state.
- Tamper check: flag edits to test files / check configs.
- Parallel worktree "council" mode (implement N candidates, review, pick).
- `--plan-file` editing loop, `harness approve/reject` commands, clean abort + branch rollback.
- Web/TUI dashboard over `events.jsonl`; live streaming output; cost ledger.
- Model/effort per role in `init` wizard.

---

## 14. Progress log

| Date | Phase | What was done | Next |
|---|---|---|---|
| 2026-12-30 | 0 | Research done; CLIs verified (OpenCode 2.4.1, Codex 0.128.0, Node 22.20.0, `agy` not installed); PLAN.md written | Start Phase 1 |
| 2026-12-30 | 1 | Scaffold, util, json, exec (Win `.cmd` + shell + timeout tree-kill), defaults/config + 32 passing tests | Start Phase 2 |
| 2026-12-30 | 2 | Schemas/validators, 3 provider adapters + dispatch, fake-CLI tests, `doctor` CLI. **Upgraded codex-cli 0.128.0 → 0.180.0** (old version could not use any ChatGPT-account models). Added `--skip-git-repo-check` + `-c approval_policy="never"` to codex adapter. Real smoke: OpenCode ✅ (`PONG`, 6.6s), Codex ✅ (`PONG` 15s; schema-enforced JSON 13s), agy pending install. Tests: 59/59. | Start Phase 3 |
| 2026-12-30 | 3 | Orchestrator core: `git.js`, `checks.js`, `state.js`, prompt templates + `prompts.js`, `ui.js`, `runner.js` (createRun/runLoop/resumeRun/renderSummary). 60 new tests in `git/checks/state/prompts/ui/runner` covering all §12 transitions + 9 resume-from-every-stage subtests. Fixed summary-status ordering and gate-skip-on-resume logic found by tests. **125/125 tests green** (~2.5 min). | Start Phase 4 (CLI) |
| 2026-12-30 | 4 | CLI + config UX: `src/cli.js` (`parseArgs`, `buildHelp`, `formatStatus`, commands `run/resume/status/runs/init/doctor` wired to runner/state/config/doctor), `bin/harness.js` thin entry, `harness.config.example.json`, `README.md`, `test/cli.test.js` (12 tests incl. spawned end-to-end runs via new `test-utils/fake-flow.js` scriptable provider shim). Fixed `-y` alias parsing found by tests. `PLAN.md` §9/§11 updated to match actual artifacts and non-TTY gate behavior. **137/137 tests green** (~2.6 min). | Start Phase 5 (real E2E) |
| 2026-12-30 | 5 | **v0.1.0.** Added `examples/demo-repo`, `examples/harness.config.codex-implementer.json`, `examples/README.md`. Real E2E on scratch repo with OpenCode 2.4.1 (planner+gate), Codex 0.180.0 (planReviewer+auditor read-only, implementer workspace-write stand-in): run `20261230-233716-add-a-truncate-text` completed, 3 phases, 3 commits, checks 16/16, all audits/gates approve, artifacts inspected. Fixed `doctor`: missing provider binary is a `warn` when unused by any role (fail only when needed); added test. `agy` still not installed → default implementer E2E pending user install/login (exact commands in README / examples). **140/140 tests green** (~2.5 min). | Done — v0.1.0; optional: run default config with `agy` once installed |

**Current status:** Phases 0–5 done — **v0.1.0** (2026-12-30). Only remaining item is the optional real `agy` implementer E2E, blocked on user-side install + interactive login of Antigravity CLI. **Next task:** none required; when `agy` is available run `harness doctor` then `examples/README.md` with the default config (remove the `roles` override).

**User-side to-dos (can happen any time before Phase 5 T5.3):**
1. Install Antigravity CLI: `irm https://antigravity.google/cli/install.ps1 | iex` (new terminal afterwards).
2. Run `agy` once interactively to sign in; optionally pick a model with `agy models`.
3. Verify with `node bin/harness.js doctor` (should show all three providers ✓).
4. Optional real `agy` E2E: copy `examples/demo-repo` to a scratch dir, `git init` + commit, `harness init` there + set `"checks": ["node --test"]`, then `harness run "<goal>" --repo .` (default config: OpenCode plan → agy implement → Codex audit → OpenCode gate).
5. Codex CLI was upgraded to 0.180.0 during Phase 2 (needed for headless model access).

**Resume checklist (for a human or a fresh AI session):**
1. Read this PLAN.md fully (it is the spec; keep code consistent with it — if you change the design, update PLAN.md first).
2. Check **§13** for the first unchecked task and **§14** for the latest state.
3. Run `node --test` (from `Harness/`) to see current test status.
4. Implement the next unchecked task(s) in order, tick the boxes, add a row to §14, and run tests again.
5. If something blocks you (missing CLI/login/credits), document it in §14 and continue with the next independent task or a fake-CLI test.

**Do not** commit hidden state into target repos; `.harness/` must stay locally excluded. **Do not** add npm dependencies without a strong reason (Node 22 built-ins are enough).

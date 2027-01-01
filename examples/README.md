# Examples

## `demo-repo` — tiny scratch project for a real end-to-end run

`demo-repo/` is a small zero-dependency Node project (`slugify` in `src/text.js` with
`node:test` tests) meant to be copied to a scratch directory and turned into a git repo
so you can watch the harness plan, implement, check, audit, gate and commit phases on a
real goal without touching your own project.

`harness.config.codex-implementer.json` is a ready-made harness config that uses:

- OpenCode (`plan` agent, free model) for **planner** and **gate**,
- Codex (read-only) for **planReviewer** and **auditor**,
- Codex (`--sandbox workspace-write`) as a stand-in **implementer** — useful before
  Antigravity CLI (`agy`) is installed/logged in,
- `node --test` as the harness-run check,
- human plan approval (you can pass `--yes` to auto-approve).

### Try it (PowerShell)

```powershell
$src   = "C:\Users\MAYURESH\Desktop\Project\Harness\examples\demo-repo"
$harness = "C:\Users\MAYURESH\Desktop\Project\Harness\bin\harness.js"
$demo  = Join-Path $env:TEMP "harness-demo-repo"

Copy-Item -Recurse $src $demo
Set-Location $demo
git init -q
git config user.name  "Harness Demo"
git config user.email "demo@example.test"
git add -A
git commit -q -m "initial demo project"

node $harness doctor --repo . --config "$src\..\harness.config.codex-implementer.json"
node $harness run 'Add a truncate(text, maxLength) helper to src/text.js and a CLI for it. truncate must return text unchanged when its length is at most maxLength; otherwise cut it and append three dots (...) so the result is at most maxLength characters (when maxLength is less than 3, return a single dot repeated maxLength times). Add a small CLI src/cli.js that supports: node src/cli.js truncate "<text>" <maxLength> — it prints the truncated result and exits with code 1 and a usage message on invalid arguments. Add tests for both in test/, and document the new function and CLI in README.md.' --repo . --config "$src\..\harness.config.codex-implementer.json"
```

After the run:

```powershell
git log --oneline --decorate      # one commit per approved phase on harness/<runId>
node $harness runs --repo .       # list runs
node $harness status <runId> --repo .   # stage, phase progress, commits, events
Get-Content .harness\runs\<runId>\summary.md
```

To use the default stack (Antigravity writes the code), install + log in to `agy` first
and drop the `roles` override — either use the built-in defaults or `harness init` in the
demo repo and set `"checks": ["node --test"]`.

Exit codes: `0` completed, `1` error/failed, `2` blocked or waiting for a human, `3`
usage error. If the run stops at `blocked`, follow the printed `harness resume …` command.

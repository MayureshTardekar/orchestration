import fs from 'node:fs';
import path from 'node:path';
import {
  ConfigError,
  applyLimitOverrides,
  exampleConfig,
  loadConfig,
  normalizeConfig,
} from './config.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { gitRoot } from './git.js';
import { RunnerError, createRun, resumeRun, runLoop } from './runner.js';
import {
  StateError,
  assertValidRunId,
  listRuns,
  loadState,
  readEvents,
  runDirFor,
  runsRoot,
} from './state.js';
import { createUi } from './ui.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

const FLAG_SPECS = {
  '--repo': { key: 'repo', type: 'value', label: '<path>' },
  '--calls': { key: 'calls', type: 'int', min: 1, max: 1000, label: 'N' },
  '--extra-calls': { key: 'extraCalls', type: 'int', min: 1, max: 1000, label: 'N' },
  '--instructions': { key: 'instructions', type: 'value', label: '<text>' },
  '--config': { key: 'config', type: 'value', label: '<path>' },
  '--yes': { key: 'yes', type: 'boolean' },
  '-y': { key: 'yes', type: 'boolean' },
  '--force': { key: 'force', type: 'boolean' },
  '--phases': { key: 'phases', type: 'int', min: 1, max: 50, label: 'N' },
  '--rounds': { key: 'rounds', type: 'int', min: 1, max: 20, label: 'N' },
  '--plan-revisions': { key: 'planRevisions', type: 'int', min: 0, max: 10, label: 'N' },
  '--plan-file': { key: 'planFile', type: 'value', label: '<plan.json>' },
  '--extra-rounds': { key: 'extraRounds', type: 'int', min: 0, max: 50, label: 'N' },
};

const COMMANDS = {
  run: { flags: ['repo', 'config', 'yes', 'phases', 'rounds', 'plan-revisions', 'plan-file', 'calls', 'instructions'], positionals: { min: 1, max: 1, name: '<goal>' } },
  resume: { flags: ['repo', 'config', 'yes', 'extra-rounds', 'extra-calls'], positionals: { min: 1, max: 1, name: '<runId>' } },
  status: { flags: ['repo', 'config'], positionals: { min: 0, max: 1, name: '<runId>' } },
  runs: { flags: ['repo', 'config'], positionals: { min: 0, max: 0 } },
  init: { flags: ['repo', 'force'], positionals: { min: 0, max: 0 } },
  doctor: { flags: ['repo', 'config'], positionals: { min: 0, max: 0 } },
};

export function buildHelp(version = VERSION) {
  return `harness ${version} — OpenCode plans · Antigravity codes · Codex audits

Usage:
  harness run "<goal>" [--repo <path>] [--config <path>] [--yes]
                       [--phases N] [--rounds N] [--plan-revisions N]
                       [--plan-file <plan.json>] [--calls N] [--instructions <text>]
  harness resume <runId> [--repo <path>] [--config <path>] [--yes] [--extra-rounds N] [--extra-calls N]
  harness status [runId] [--repo <path>] [--config <path>]
  harness runs [--repo <path>] [--config <path>]
  harness init [--repo <path>] [--force]
  harness doctor [--repo <path>] [--config <path>]
  harness --help | --version

Commands:
  run       Plan, implement, check, audit and commit phase by phase on a new branch.
  resume    Continue a blocked, failed or paused run (state is saved after every step).
  status    Show progress, calls and recent messages. Defaults to the newest run.
  runs      List all runs under <repo>/.harness/runs.
  init      Write harness.config.json into the repo.
  doctor    Check Node, git, config, provider CLIs and the target repo.

Options:
  --repo <path>          Target git repository (default: current directory).
  --config <path>        Config file (default: <repo>/harness.config.json, then built-in defaults).
  --yes, -y              Auto-approve human gates (plan approval and commit approval).
  --phases N             Override limits.maxPhases (1-50).
  --rounds N             Override limits.maxRoundsPerPhase (1-20).
  --plan-revisions N     Override limits.maxPlanRevisions (0-10).
  --calls N              Limit all agent CLI calls, including retries (default 24).
  --extra-calls N        On resume, increase the saved call limit by N.
  --instructions <text>  Include project rules in every agent brief.
  --plan-file <file>     Skip planning and use a pre-approved plan JSON file.
  --extra-rounds N       On resume, add N rounds to the phase round budget.
  --force                On init, overwrite an existing harness.config.json.

Human gates:
  With the default config the plan needs your approval in the terminal. If stdin/stdout
  are not a TTY (CI, scripts, agent shells), the run pauses with status "awaiting_human"
  and state is saved. Re-run interactively, or pass --yes to approve automatically.

Exit codes:
  0  completed / ok
  1  error / failed
  2  blocked or waiting for a human (resume to continue)
  3  usage error
`;
}

/**
 * Parse CLI arguments (no external deps).
 * @param {string[]} argv
 * @returns {{command: string, positionals: string[], flags: Record<string, any>}}
 */
export function parseArgs(argv = []) {
  if (!Array.isArray(argv)) throw new UsageError('Invalid arguments');
  if (argv.length === 0) return { command: 'help', positionals: [], flags: {} };

  const hasToken = (tokens, value) => tokens.includes(value);
  if (hasToken(argv, '--help') || hasToken(argv, '-h') || argv[0] === 'help') {
    return { command: 'help', positionals: [], flags: {} };
  }
  if (hasToken(argv, '--version') || hasToken(argv, '-v') || argv[0] === 'version') {
    return { command: 'version', positionals: [], flags: {} };
  }

  const [command, ...rest] = argv;
  if (command.startsWith('-')) {
    throw new UsageError(`Unknown option "${command}"`);
  }
  const spec = COMMANDS[command];
  if (!spec) {
    throw new UsageError(`Unknown command "${command}"`);
  }
  const allowed = new Set(spec.flags.map((name) => `--${name}`));
  if (allowed.has('--yes')) allowed.add('-y');

  const flags = {};
  const positionals = [];
  let literal = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (literal) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      literal = true;
      continue;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }
    const eq = token.startsWith('--') ? token.indexOf('=') : -1;
    const name = eq === -1 ? token : token.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : token.slice(eq + 1);
    const flagSpec = FLAG_SPECS[name];
    if (!flagSpec) {
      throw new UsageError(`Unknown option "${name}" for "${command}"`);
    }
    if (!allowed.has(name)) {
      throw new UsageError(`Option "${name}" is not valid for "${command}"`);
    }
    if (flagSpec.type === 'boolean') {
      if (inlineValue !== undefined) {
        throw new UsageError(`Option "${name}" does not take a value`);
      }
      flags[flagSpec.key] = true;
      continue;
    }
    let raw;
    if (inlineValue !== undefined) {
      raw = inlineValue;
    } else {
      if (i + 1 >= rest.length) {
        throw new UsageError(`Option "${name}" needs a value ${flagSpec.label || ''}`.trim());
      }
      raw = rest[(i += 1)];
    }
    if (flagSpec.type === 'int') {
      if (!/^-?\d+$/.test(String(raw))) {
        throw new UsageError(
          `Option "${name}" must be an integer between ${flagSpec.min} and ${flagSpec.max} (got "${raw}")`,
        );
      }
      const num = Number(raw);
      if (!Number.isInteger(num) || num < flagSpec.min || num > flagSpec.max) {
        throw new UsageError(
          `Option "${name}" must be an integer between ${flagSpec.min} and ${flagSpec.max} (got "${raw}")`,
        );
      }
      flags[flagSpec.key] = num;
    } else {
      if (String(raw).length === 0) {
        throw new UsageError(`Option "${name}" needs a non-empty value`);
      }
      flags[flagSpec.key] = String(raw);
    }
  }

  const p = spec.positionals;
  if (positionals.length < p.min) {
    const example = command === 'run' ? ' "<goal>"' : p.name ? ` ${p.name}` : '';
    throw new UsageError(`"harness ${command}" requires ${p.name || 'an argument'} (usage: harness ${command}${example})`);
  }
  if (p.max !== undefined && positionals.length > p.max) {
    const extra = positionals.slice(p.max);
    throw new UsageError(
      p.max === 0
        ? `"harness ${command}" does not take positional arguments (got "${extra[0]}")`
        : `Unexpected argument "${extra[0]}" (quote arguments containing spaces)`,
    );
  }
  return { command, positionals, flags };
}

function shortSha(sha) {
  return sha ? String(sha).slice(0, 10) : '—';
}

/** Human-readable summary of a run state (used by `harness status`). */
export function formatStatus(state, { lastEvents = 8 } = {}) {
  const lines = [];
  lines.push(`Run ${state.id} — ${state.status}`);
  lines.push(`  Goal:     ${state.goal}`);
  lines.push(`  Stage:    ${state.stage}`);
  lines.push(
    `  Branch:   ${state.branch}${state.baseBranch ? ` (from ${state.baseBranch} @ ${shortSha(state.baseCommit)})` : ''}`,
  );
  lines.push(`  Repo:     ${state.repo}`);
  lines.push(`  Run dir:  ${path.resolve(state.runDir)}`);
  if (state.plan) {
    lines.push(`  Plan:     ${state.plan.title} (${state.plan.phases.length} phase(s))`);
    lines.push(
      `  Progress: phase ${state.phaseIndex + 1}/${state.plan.phases.length}, round ${state.round}/${state.maxRoundsPerPhase}`,
    );
  }
  lines.push(`  Created:  ${state.createdAt}`);
  lines.push(`  Updated:  ${state.updatedAt}`);
  if (state.error) {
    lines.push(`  Error:    ${state.error.message}`);
    if (state.error.artifactDir) {
      lines.push(`  Artifacts: ${path.join(state.runDir, state.error.artifactDir)}`);
    }
  }
  if (state.phases?.length) {
    lines.push('  Phases:');
    for (const ps of state.phases) {
      const rounds = (ps.rounds || []).length;
      const commit = ps.commit ? ` commit ${String(ps.commit).slice(0, 10)}` : '';
      lines.push(`    ${ps.index + 1}. [${ps.status}] ${ps.title} — ${rounds} round(s)${commit}`);
    }
  }
  lines.push('  Agent calls: ' + (state.calls?.length || 0) + (state.callLimit ? '/' + state.callLimit : ''));
  if (state.status === 'running' && state.activeRole) {
    lines.push('  Working: ' + state.config.roles[state.activeRole].provider + ' · ' + state.activeRole);
  }
  if (state.messages?.length) {
    lines.push('  Conversation: ' + path.join(state.runDir, 'agent-talk.md'));
    for (const m of state.messages.slice(-4)) {
      lines.push('    ' + m.from + ' → ' + m.to + '  ' + m.text.split('\n')[0].slice(0, 180));
    }
  }
  const events = readEvents(state.runDir, { limit: lastEvents });
  if (events.length) {
    lines.push(`  Recent events:`);
    for (const ev of events) {
      const where = ev.phase !== null && ev.phase !== undefined ? ` p${ev.phase + 1}` : '';
      const rd = ev.round !== null && ev.round !== undefined && ev.phase !== null ? ` r${ev.round}` : '';
      lines.push(`    ${ev.ts}  ${ev.type}${where}${rd}${ev.message ? ` — ${ev.message}` : ''}`);
    }
  }
  return lines.join('\n');
}

function resumeCommandFor(state, repo, { suggestExtraRounds = false } = {}) {
  const needsExtra =
    suggestExtraRounds &&
    Boolean(state.feedback) &&
    (state.stage === 'checks' || state.stage === 'gate') &&
    state.round >= state.maxRoundsPerPhase;
  const calls = state.calls?.length >= state.callLimit ? ' --extra-calls 5' : '';
  const extra = needsExtra ? ' --extra-rounds 2' : '';
  const yes = state.status === 'awaiting_human' ? ' --yes' : '';
  return `harness resume ${state.id} --repo "${path.resolve(repo)}"${extra}${calls}${yes}`;
}

function printOutcome(state, repo, ui, { interactiveHint = false } = {}) {
  if (state.status === 'completed') {
    ui.blank();
    ui.ok(`Done — run ${state.id} completed on branch ${state.branch}`);
    ui.info(`  summary: ${path.join(path.resolve(state.runDir), 'summary.md')}`);
    return 0;
  }
  ui.blank();
  if (state.status === 'awaiting_human') {
    ui.warn(`Run ${state.id} is waiting for human input: ${state.error?.message || 'approval required'}`);
    if (interactiveHint) {
      ui.info('  Re-run this command in an interactive terminal, or resume non-interactively with --yes:');
    } else {
      ui.info('  Resume with --yes to auto-approve, or re-run in an interactive terminal:');
    }
    ui.info(`  ${resumeCommandFor(state, repo)}`);
    return 2;
  }
  if (state.status === 'blocked') {
    ui.error(`Run ${state.id} is blocked at stage "${state.stage}": ${state.error?.message || 'no details'}`);
    if (state.error?.artifactDir) {
      ui.info(`  artifacts: ${path.join(path.resolve(state.runDir), state.error.artifactDir)}`);
    }
    ui.info('  State is saved. Resume with:');
    ui.info(`  ${resumeCommandFor(state, repo, { suggestExtraRounds: true })}`);
    return 2;
  }
  ui.error(`Run ${state.id} failed: ${state.error?.message || 'unknown error'}`);
  if (state.error?.artifactDir) {
    ui.info(`  artifacts: ${path.join(path.resolve(state.runDir), state.error.artifactDir)}`);
  }
  ui.info(`  Inspect: harness status ${state.id} --repo "${path.resolve(repo)}"`);
  ui.info(`  Retry with: harness resume ${state.id} --repo "${path.resolve(repo)}"`);
  return 1;
}

async function resolveRepoRoot(target) {
  const root = await gitRoot(target);
  return root || target;
}

function loadRepoConfig({ repo, configPath, cwd }) {
  const loaded = loadConfig({ repo, configPath, cwd });
  return loaded;
}

function configsDiffer(a, b) {
  try {
    return JSON.stringify(a) !== JSON.stringify(b);
  } catch {
    return true;
  }
}

// ------------------------------------------------------------------ commands

async function cmdRun({ positionals, flags, cwd, stdin, stdout, stderr }) {
  const goal = positionals[0].trim();
  if (!goal) {
    stderr.write('harness: goal must not be empty\n');
    return 3;
  }
  const target = path.resolve(cwd, flags.repo || '.');
  if (!fs.existsSync(target)) {
    stderr.write(`harness: repo path does not exist: ${target}\n`);
    return 1;
  }
  const root = await gitRoot(target);
  if (!root) {
    stderr.write(
      `harness: Not a git repository: ${target}\n` +
        '  `harness run` needs a git repo with at least one commit. Run `git init` and commit your project first.\n',
    );
    return 1;
  }

  let config;
  try {
    const loaded = loadRepoConfig({ repo: root, configPath: flags.config, cwd });
    config = loaded.config;
    if (flags.phases !== undefined || flags.rounds !== undefined || flags.planRevisions !== undefined) {
      config = applyLimitOverrides(config, {
        phases: flags.phases,
        rounds: flags.rounds,
        planRevisions: flags.planRevisions,
      });
    }
  } catch (err) {
    if (err instanceof ConfigError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  }

  let plan = null;
  if (flags.planFile) {
    const file = path.resolve(cwd, flags.planFile);
    if (!fs.existsSync(file)) {
      stderr.write(`harness: plan file not found: ${file}\n`);
      return 1;
    }
    try {
      plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      stderr.write(`harness: could not parse plan file ${file}: ${err.message}\n`);
      return 1;
    }
  }

  const ui = createUi({ yes: Boolean(flags.yes), input: stdin, output: stdout });
  let state;
  try {
    state = await createRun({ repo: root, goal, config, plan, callLimit: flags.calls ?? 24, instructions: flags.instructions });
  } catch (err) {
    if (err instanceof RunnerError || err instanceof ConfigError || err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  }

  ui.step('run', `${state.id} · branch ${state.branch}`);
  ui.info(`  run dir: ${path.resolve(state.runDir)}`);
  if (plan) ui.info(`  using pre-approved plan: ${plan.title} (${state.phases.length} phase(s))`);
  ui.blank();

  const removeSigint = () => {};
  const onSigint = () => {
    ui.warn(
      `\nInterrupted — state saved. Resume with: harness resume ${state.id} --repo "${path.resolve(state.repo)}"`,
    );
    process.exit(130);
  };
  process.once('SIGINT', onSigint);
  let finalState;
  try {
    finalState = await runLoop(state, { ui });
  } catch (err) {
    if (err instanceof RunnerError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', onSigint);
    removeSigint();
  }
  return printOutcome(finalState, root, ui);
}

async function cmdResume({ positionals, flags, cwd, stdin, stdout, stderr }) {
  const runId = positionals[0];
  try {
    assertValidRunId(runId);
  } catch (err) {
    if (err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 3;
    }
    throw err;
  }

  const target = path.resolve(cwd, flags.repo || '.');
  if (!fs.existsSync(target)) {
    stderr.write(`harness: repo path does not exist: ${target}\n`);
    return 1;
  }
  const root = await gitRoot(target);
  if (!root) {
    stderr.write(`harness: Not a git repository: ${target}\n`);
    return 1;
  }

  let currentConfig;
  let configSource = null;
  try {
    const loaded = loadRepoConfig({ repo: root, configPath: flags.config, cwd });
    currentConfig = loaded.config;
    configSource = loaded.source;
  } catch (err) {
    if (err instanceof ConfigError && flags.config) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    // A broken repo config shouldn't prevent resuming a run whose state saves a good config.
    currentConfig = normalizeConfig({});
  }

  let state;
  try {
    const dir = runDirFor(root, currentConfig, runId);
    if (!fs.existsSync(dir)) {
      stderr.write(
        `harness: run "${runId}" not found under ${runsRoot(root, currentConfig)}\n` +
          `  List runs with: harness runs --repo "${root}"\n`,
      );
      return 1;
    }
    state = loadState(dir);
  } catch (err) {
    if (err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  }

  const ui = createUi({ yes: Boolean(flags.yes), input: stdin, output: stdout });
  if (configSource && configsDiffer(currentConfig, state.config)) {
    ui.warn(
      `Config file ${configSource} differs from the config saved with run ${state.id} — using the saved run config (PLAN.md §9).`,
    );
  }

  const onSigint = () => {
    ui.warn(
      `\nInterrupted — state saved. Resume with: harness resume ${state.id} --repo "${path.resolve(state.repo)}"`,
    );
    process.exit(130);
  };
  process.once('SIGINT', onSigint);
  let finalState;
  try {
    finalState = await resumeRun(state, {
      ui,
      yes: Boolean(flags.yes),
      extraRounds: flags.extraRounds ?? 0,
      extraCalls: flags.extraCalls ?? 0,
    });
  } catch (err) {
    if (err instanceof RunnerError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    if (err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  } finally {
    process.removeListener('SIGINT', onSigint);
  }
  return printOutcome(finalState, root, ui);
}

async function locateRun({ root, configPath, cwd, runId }) {
  const loaded = loadRepoConfig({ repo: root, configPath, cwd });
  const dir = runDirFor(root, loaded.config, runId);
  if (!fs.existsSync(dir)) {
    return { found: false, dir, config: loaded.config };
  }
  return { found: true, dir, config: loaded.config };
}

async function cmdStatus({ positionals, flags, cwd, stdout, stderr }) {
  let runId = positionals[0];
  try {
    if (runId !== undefined) assertValidRunId(runId);
  } catch (err) {
    if (err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 3;
    }
    throw err;
  }
  const target = path.resolve(cwd, flags.repo || '.');
  if (!fs.existsSync(target)) {
    stderr.write(`harness: repo path does not exist: ${target}\n`);
    return 1;
  }
  const root = await resolveRepoRoot(target);
  try {
    if (!runId) {
      const { config } = loadRepoConfig({ repo: root, configPath: flags.config, cwd });
      runId = listRuns(root, config.stateDir)[0]?.id;
      if (!runId) {
        stdout.write('No runs yet. Start with harness run "<goal>".\n');
        return 0;
      }
    }
    const located = await locateRun({ root, configPath: flags.config, cwd, runId });
    if (!located.found) {
      stderr.write(
        `harness: run "${runId}" not found under ${runsRoot(root, located.config)}\n` +
          `  List runs with: harness runs --repo "${root}"\n`,
      );
      return 1;
    }
    const state = loadState(located.dir);
    stdout.write(`${formatStatus(state)}\n`);
    if (['blocked', 'awaiting_human', 'failed'].includes(state.status)) {
      stdout.write(`\nResume with: ${resumeCommandFor(state, root, { suggestExtraRounds: true })}\n`);
    }
    return 0;
  } catch (err) {
    if (err instanceof ConfigError || err instanceof StateError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

async function cmdRuns({ flags, cwd, stdout, stderr }) {
  const target = path.resolve(cwd, flags.repo || '.');
  if (!fs.existsSync(target)) {
    stderr.write(`harness: repo path does not exist: ${target}\n`);
    return 1;
  }
  const root = await resolveRepoRoot(target);
  try {
    const loaded = loadRepoConfig({ repo: root, configPath: flags.config, cwd });
    const runs = listRuns(root, loaded.config.stateDir);
    if (runs.length === 0) {
      stdout.write(`No runs found under ${runsRoot(root, loaded.config)}\n`);
      return 0;
    }
    stdout.write(`Runs under ${runsRoot(root, loaded.config)}:\n`);
    for (const run of runs) {
      const progress = run.phaseCount > 0 ? `${run.phaseIndex + 1}/${run.phaseCount}` : '-';
      const goal = run.goal.replace(/\s+/g, ' ');
      const clipped = goal.length > 60 ? `${goal.slice(0, 57)}...` : goal;
      stdout.write(
        `  ${run.id}  ${run.status}  stage=${run.stage}  phase=${progress}  round=${run.round}  ${run.updatedAt}  goal: ${clipped}\n`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof ConfigError) {
      stderr.write(`harness: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

async function cmdInit({ flags, cwd, stdout, stderr }) {
  const target = path.resolve(cwd, flags.repo || '.');
  if (!fs.existsSync(target)) {
    stderr.write(`harness: repo path does not exist: ${target}\n`);
    return 1;
  }
  const root = await resolveRepoRoot(target);
  const file = path.join(root, 'harness.config.json');
  if (fs.existsSync(file) && !flags.force) {
    stderr.write(
      `harness: ${file} already exists. Pass --force to overwrite it (your edits would be lost).\n`,
    );
    return 1;
  }
  fs.writeFileSync(file, `${JSON.stringify(exampleConfig(), null, 2)}\n`);
  stdout.write(
    [
      `✓ Wrote ${file}`,
      '',
      'Next steps:',
      '  1. Edit harness.config.json if needed (roles, providers, checks, limits, gates).',
      '  2. Commit the config or ignore it locally so the working tree is clean.',
      '     Install + sign in to Antigravity CLI (default implementer):',
      '       PowerShell: irm https://antigravity.google/cli/install.ps1 | iex',
      '       then run `agy` once interactively to sign in.',
      `  3. Verify your setup: harness doctor --repo "${root}"`,
      `  4. Start a run:       harness run "your goal" --repo "${root}"`,
      '',
    ].join('\n'),
  );
  return 0;
}

async function cmdDoctor({ flags, cwd, stdout }) {
  const report = await runDoctor({
    repo: flags.repo,
    configPath: flags.config,
    cwd,
  });
  stdout.write(`${formatDoctorReport(report)}\n`);
  return report.ok ? 0 : 1;
}

/**
 * CLI entry point. Returns the process exit code (0 ok, 1 error/failed,
 * 2 blocked/awaiting human, 3 usage error).
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const cwd = io.cwd || process.cwd();
  const stdin = io.stdin || process.stdin;
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      stderr.write(`harness: ${err.message}\nRun \`harness --help\` for usage.\n`);
      return 3;
    }
    throw err;
  }

  const { command, positionals, flags } = parsed;
  if (command === 'help') {
    stdout.write(buildHelp(VERSION));
    return 0;
  }
  if (command === 'version') {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  const ctx = { positionals, flags, cwd, stdin, stdout, stderr };
  switch (command) {
    case 'run':
      return cmdRun(ctx);
    case 'resume':
      return cmdResume(ctx);
    case 'status':
      return cmdStatus(ctx);
    case 'runs':
      return cmdRuns(ctx);
    case 'init':
      return cmdInit(ctx);
    case 'doctor':
      return cmdDoctor(ctx);
    default:
      stderr.write(`harness: Unknown command "${command}"\n`);
      return 3;
  }
}

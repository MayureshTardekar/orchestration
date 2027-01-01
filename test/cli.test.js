import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { UsageError, buildHelp, parseArgs } from '../src/cli.js';
import { exampleConfig, normalizeConfig } from '../src/config.js';
import { spawnCommand } from '../src/exec.js';
import { readEvents } from '../src/state.js';
import { git, makeGitRepo, makeTempDir, removeDir } from '../test-utils/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.join(here, '..', 'bin', 'harness.js');
const fakeFlowScript = path.join(here, '..', 'test-utils', 'fake-flow.js');
const PKG = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
const isWin = process.platform === 'win32';

// ------------------------------------------------------------ fake shims

const shimDir = makeTempDir('harness-flow-shims-');
const SHIMS = {};
for (const provider of ['opencode', 'codex', 'agy']) {
  const file = path.join(shimDir, `${provider}${isWin ? '.cmd' : '.sh'}`);
  fs.writeFileSync(
    file,
    isWin
      ? `@echo off\r\n"${process.execPath}" "${fakeFlowScript}" ${provider} %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakeFlowScript}" ${provider} "$@"\n`,
  );
  if (!isWin) fs.chmodSync(file, 0o755);
  SHIMS[provider] = file;
}
process.on('exit', () => removeDir(shimDir));

// -------------------------------------------------------------- helpers

function mergeDeep(base, over) {
  if (over === undefined) return base;
  if (Array.isArray(over)) return over.slice();
  if (over && typeof over === 'object' && base && typeof base === 'object' && !Array.isArray(base)) {
    const out = { ...base };
    for (const [key, value] of Object.entries(over)) out[key] = mergeDeep(base[key], value);
    return out;
  }
  return over;
}

/**
 * Write a scenario + config (outside the repo, so the tree stays clean) and
 * return env vars + inspection helpers for the fake-flow provider shims.
 */
function createFlow(repo, { config = {}, scenario = {} } = {}) {
  const dir = makeTempDir('harness-flow-data-');
  const scenarioFile = path.join(dir, 'scenario.json');
  const stateFile = path.join(dir, 'state.json');
  const logFile = path.join(dir, 'calls.jsonl');
  const configFile = path.join(dir, 'harness.config.json');
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2));

  const baseConfig = {
    providers: {
      opencode: { command: SHIMS.opencode },
      codex: { command: SHIMS.codex },
      antigravity: { command: SHIMS.agy },
    },
    gates: { plan: 'auto', commit: 'auto' },
    limits: { agentTimeoutMinutes: 2, checkTimeoutMinutes: 1 },
  };
  const writeConfig = (nextConfig) => {
    const merged = mergeDeep(baseConfig, nextConfig);
    fs.writeFileSync(configFile, JSON.stringify(merged, null, 2));
    return merged;
  };
  const resolved = writeConfig(config);

  const flow = {
    dir,
    configFile,
    scenarioFile,
    stateFile,
    logFile,
    config: resolved,
    env: {
      FAKE_FLOW_SCENARIO: scenarioFile,
      FAKE_FLOW_STATE: stateFile,
      FAKE_FLOW_LOG: logFile,
    },
    calls() {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    roles() {
      return flow.calls().map((c) => `${c.provider}:${c.role}`);
    },
    writeConfig,
    cleanup() {
      removeDir(dir);
    },
  };
  return flow;
}

function runCli(args, { cwd, env = {}, stdin = '' } = {}) {
  return spawnCommand(process.execPath, [binPath, ...args], {
    cwd: cwd || process.cwd(),
    stdin,
    env: { NO_COLOR: '1', ...env },
    timeoutMs: 180000,
  });
}

function slashes(text) {
  return String(text ?? '').replace(/\\/g, '/');
}

function runIds(repo) {
  const root = path.join(repo, '.harness', 'runs');
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((name) => fs.existsSync(path.join(root, name, 'state.json')))
    .sort();
}

function readRun(repo, id) {
  return JSON.parse(fs.readFileSync(path.join(repo, '.harness', 'runs', id, 'state.json'), 'utf8'));
}

function markerCheck() {
  return `"${process.execPath}" -e "const fs=require('fs');const t=fs.existsSync('marker.txt')?fs.readFileSync('marker.txt','utf8').trim():'';process.exit(t==='good'?0:1)"`;
}

function phase(title, extra = {}) {
  return {
    title,
    description: `Do ${title}.`,
    acceptance: [`${title} is complete`],
    checks: [],
    ...extra,
  };
}

function planOf(phases, title = 'Fake plan') {
  return { title, summary: `Plan: ${title}`, phases };
}

function commitSubjects(repo) {
  return git(repo, ['log', '--format=%s'])
    .split(/\r?\n/)
    .filter(Boolean);
}

// ------------------------------------------------------- parseArgs (unit)

test('parseArgs handles help, version, commands, flags and positionals', () => {
  for (const argv of [[], ['--help'], ['-h'], ['help'], ['run', '--help']]) {
    assert.deepEqual(parseArgs(argv).command, 'help', `argv ${JSON.stringify(argv)}`);
  }
  for (const argv of [['--version'], ['-v'], ['version']]) {
    assert.deepEqual(parseArgs(argv).command, 'version');
  }

  assert.deepEqual(parseArgs(['run', 'Build a thing']), {
    command: 'run',
    positionals: ['Build a thing'],
    flags: {},
  });

  assert.deepEqual(
    parseArgs([
      'run',
      'Build a thing',
      '--repo',
      'C:/x',
      '--config=cfg.json',
      '--yes',
      '--phases',
      '4',
      '--rounds=2',
      '--plan-revisions',
      '0',
      '--plan-file',
      'plan.json',
    ]),
    {
      command: 'run',
      positionals: ['Build a thing'],
      flags: {
        repo: 'C:/x',
        config: 'cfg.json',
        yes: true,
        phases: 4,
        rounds: 2,
        planRevisions: 0,
        planFile: 'plan.json',
      },
    },
  );

  assert.deepEqual(parseArgs(['run', '-y', 'g']), {
    command: 'run',
    positionals: ['g'],
    flags: { yes: true },
  });
  assert.deepEqual(parseArgs(['run', '--', '--weird goal']), {
    command: 'run',
    positionals: ['--weird goal'],
    flags: {},
  });
  assert.deepEqual(parseArgs(['resume', 'run-1', '--extra-rounds', '2', '--yes']), {
    command: 'resume',
    positionals: ['run-1'],
    flags: { extraRounds: 2, yes: true },
  });
  assert.deepEqual(parseArgs(['status', 'id']), { command: 'status', positionals: ['id'], flags: {} });
  assert.deepEqual(parseArgs(['runs']), { command: 'runs', positionals: [], flags: {} });
  assert.deepEqual(parseArgs(['init', '--force']), {
    command: 'init',
    positionals: [],
    flags: { force: true },
  });
  assert.deepEqual(parseArgs(['doctor', '--repo', 'x']), {
    command: 'doctor',
    positionals: [],
    flags: { repo: 'x' },
  });
  assert.equal(parseArgs(['resume', 'id', '--extra-rounds', '0']).flags.extraRounds, 0);
});

test('parseArgs rejects bad commands, flags and values with UsageError', () => {
  const cases = [
    [['bogus'], /Unknown command "bogus"/],
    [['--bogus'], /Unknown option "--bogus"/],
    [['run'], /"harness run" requires <goal>/],
    [['run', 'a', 'b'], /Unexpected argument "b"/],
    [['run', 'g', '--wat'], /Unknown option "--wat"/],
    [['run', 'g', '--extra-rounds', '2'], /not valid for "run"/],
    [['resume', 'id', '--phases', '2'], /not valid for "resume"/],
    [['runs', 'extra'], /"harness runs" does not take positional arguments/],
    [['run', 'g', '--phases', '0'], /"--phases" must be an integer between 1 and 50/],
    [['run', 'g', '--phases', 'abc'], /"--phases" must be an integer between 1 and 50/],
    [['run', 'g', '--phases'], /Option "--phases" needs a value N/],
    [['run', 'g', '--rounds', '21'], /"--rounds" must be an integer between 1 and 20/],
    [['run', 'g', '--plan-revisions', '11'], /"--plan-revisions" must be an integer between 0 and 10/],
    [['run', 'g', '--plan-revisions', '-1'], /"--plan-revisions" must be an integer between 0 and 10/],
    [['run', 'g', '--yes=true'], /Option "--yes" does not take a value/],
    [['run', 'g', '--repo='], /Option "--repo" needs a non-empty value/],
    [['run', 'g', '--calls', '0'], /"--calls" must be an integer/],
    [['init', 'x'], /"harness init" does not take positional arguments/],
    [['run', '--'], /"harness run" requires <goal>/],
  ];
  for (const [argv, pattern] of cases) {
    assert.throws(
      () => parseArgs(argv),
      (err) => {
        assert.ok(err instanceof UsageError, `argv ${JSON.stringify(argv)} should throw UsageError`);
        assert.match(err.message, pattern);
        return true;
      },
      `argv ${JSON.stringify(argv)}`,
    );
  }
});

test('buildHelp mentions every command, flag, gate note and exit code', () => {
  const help = buildHelp('9.9.9');
  assert.match(help, /^harness 9\.9\.9 —/);
  for (const command of ['run', 'resume', 'status', 'runs', 'init', 'doctor', '--help | --version']) {
    assert.ok(help.includes(command), `help should mention ${command}`);
  }
  for (const flag of [
    '--repo',
    '--config',
    '--yes',
    '--phases',
    '--rounds',
    '--plan-revisions',
    '--plan-file',
    '--extra-rounds',
    '--force',
  ]) {
    assert.ok(help.includes(flag), `help should mention ${flag}`);
  }
  assert.match(help, /Exit codes:/);
  assert.match(help, /awaiting_human/);
});

test('harness.config.example.json matches the built-in defaults and validates', () => {
  const examplePath = path.join(here, '..', 'harness.config.example.json');
  const parsed = JSON.parse(fs.readFileSync(examplePath, 'utf8'));
  assert.deepEqual(parsed, exampleConfig());
  assert.deepEqual(normalizeConfig(parsed), exampleConfig());
});

// -------------------------------------------------------- spawned CLI

test('CLI --help, --version and usage errors return the right exit codes', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.exitCode, 0, help.stderr);
  assert.match(help.stdout, new RegExp(`^harness ${PKG.version.replace(/\./g, '\\.')} —`));
  assert.match(help.stdout, /harness resume <runId>/);
  assert.match(help.stdout, /Exit codes:/);

  const version = await runCli(['--version']);
  assert.equal(version.exitCode, 0);
  assert.equal(version.stdout.trim(), PKG.version);

  const unknown = await runCli(['frobnicate']);
  assert.equal(unknown.exitCode, 3);
  assert.match(unknown.stderr, /Unknown command "frobnicate"/);
  assert.match(unknown.stderr, /harness --help/);

  const missingGoal = await runCli(['run']);
  assert.equal(missingGoal.exitCode, 3);
  assert.match(missingGoal.stderr, /requires <goal>/);

  const badInt = await runCli(['run', 'do it', '--phases', '0']);
  assert.equal(badInt.exitCode, 3);
  assert.match(badInt.stderr, /--phases.*between 1 and 50/);

  const badFlag = await runCli(['run', 'do it', '--extra-rounds', '2']);
  assert.equal(badFlag.exitCode, 3);
  assert.match(badFlag.stderr, /not valid for "run"/);

  const emptyGoal = await runCli(['run', '   ']);
  assert.equal(emptyGoal.exitCode, 3);
  assert.match(emptyGoal.stderr, /goal must not be empty/);

  const badRunId = await runCli(['status', '../evil']);
  assert.equal(badRunId.exitCode, 3);
  assert.match(badRunId.stderr, /Invalid run id/);
});

test('harness run preflight rejects non-repos, dirty trees, bad config and bad plan files', async () => {
  // Not a git repository.
  const nonRepo = makeTempDir('harness-cli-nonrepo-');
  try {
    const res = await runCli(['run', 'Add a thing', '--repo', nonRepo, '--yes']);
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /Not a git repository/);
    assert.match(res.stderr, /git init/);
    assert.equal(fs.existsSync(path.join(nonRepo, '.harness')), false);
  } finally {
    removeDir(nonRepo);
  }

  // Non-existent repo path.
  const missingDir = makeTempDir('harness-cli-missing-');
  try {
    const res = await runCli(['run', 'Add a thing', '--repo', path.join(missingDir, 'nope'), '--yes']);
    assert.equal(res.exitCode, 1);
    assert.match(res.stderr, /repo path does not exist/);
  } finally {
    removeDir(missingDir);
  }

  // Dirty working tree.
  {
    const { repo, cleanup } = makeGitRepo();
    try {
      fs.writeFileSync(path.join(repo, 'README.md'), 'dirty change\n');
      const res = await runCli(['run', 'Add a thing', '--repo', repo, '--yes']);
      assert.equal(res.exitCode, 1);
      assert.match(res.stderr, /not clean/i);
      assert.equal(fs.existsSync(path.join(repo, '.harness')), false);
      assert.equal(git(repo, ['branch', '--list', 'harness/*']), '');
    } finally {
      cleanup();
    }
  }

  // Config and plan-file errors never create a run or branch.
  {
    const { repo, cleanup } = makeGitRepo();
    const flow = createFlow(repo);
    try {
      const missingCfg = await runCli([
        'run',
        'Add a thing',
        '--repo',
        repo,
        '--config',
        path.join(flow.dir, 'nope.json'),
        '--yes',
      ]);
      assert.equal(missingCfg.exitCode, 1);
      assert.match(missingCfg.stderr, /Config file not found/);

      const badCfgFile = path.join(flow.dir, 'bad-schema.json');
      fs.writeFileSync(badCfgFile, JSON.stringify({ gates: { plan: 'maybe' } }));
      const badCfg = await runCli([
        'run',
        'Add a thing',
        '--repo',
        repo,
        '--config',
        badCfgFile,
        '--yes',
      ]);
      assert.equal(badCfg.exitCode, 1);
      assert.match(badCfg.stderr, /Invalid harness config/);
      assert.match(badCfg.stderr, /gates\.plan/);

      const brokenJson = path.join(flow.dir, 'broken.json');
      fs.writeFileSync(brokenJson, '{not json');
      const parseCfg = await runCli([
        'run',
        'Add a thing',
        '--repo',
        repo,
        '--config',
        brokenJson,
        '--yes',
      ]);
      assert.equal(parseCfg.exitCode, 1);
      assert.match(parseCfg.stderr, /Could not parse config file/);

      const baseArgs = ['run', 'Add a thing', '--repo', repo, '--config', flow.configFile, '--yes'];

      const missingPlan = await runCli([
        ...baseArgs,
        '--plan-file',
        path.join(flow.dir, 'no-plan.json'),
      ]);
      assert.equal(missingPlan.exitCode, 1);
      assert.match(missingPlan.stderr, /plan file not found/);

      const badPlanJson = path.join(flow.dir, 'bad-plan.json');
      fs.writeFileSync(badPlanJson, '{oops');
      const parsePlan = await runCli([...baseArgs, '--plan-file', badPlanJson]);
      assert.equal(parsePlan.exitCode, 1);
      assert.match(parsePlan.stderr, /could not parse plan file/);

      const invalidPlan = path.join(flow.dir, 'invalid-plan.json');
      fs.writeFileSync(invalidPlan, JSON.stringify({ title: '', summary: '', phases: [] }));
      const badPlan = await runCli([...baseArgs, '--plan-file', invalidPlan]);
      assert.equal(badPlan.exitCode, 1);
      assert.match(badPlan.stderr, /Invalid plan/);

      assert.deepEqual(runIds(repo), []);
      assert.equal(git(repo, ['branch', '--list', 'harness/*']), '');
      assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), 'master');
      assert.deepEqual(flow.calls(), [], 'no provider should be called before preflight passes');
    } finally {
      cleanup();
      flow.cleanup();
    }
  }
});

test('harness run completes a 2-phase plan end-to-end, then status/runs report it', async () => {
  const { repo, cleanup } = makeGitRepo();
  const flow = createFlow(repo, {
    scenario: {
      plan: planOf(
        [
          phase('Create marker', {
            acceptance: ['marker.txt contains good'],
            checks: [markerCheck()],
          }),
          phase('Record second phase', {
            acceptance: ['implementation log has two phases'],
          }),
        ],
        'Marker feature plan',
      ),
    },
  });
  try {
    const res = await runCli([
      'run',
      'Add the marker feature',
      '--repo',
      repo,
      '--config',
      flow.configFile,
      '--yes',
    ], { env: flow.env });
    assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);

    const ids = runIds(repo);
    assert.equal(ids.length, 1);
    const id = ids[0];
    assert.match(id, /^\d{8}-\d{6}-add-the-marker-feature$/);
    assert.match(res.stdout, new RegExp(`Done — run ${id} completed on branch harness/${id}`));
    assert.match(slashes(res.stdout), new RegExp(`summary: .*${id}.*summary\\.md`));

    // All five roles went through the real adapters in the configured routing.
    assert.deepEqual(flow.roles(), [
      'opencode:plan',
      'codex:planReview',
      'agy:implement',
      'codex:audit',
      'opencode:gate',
      'agy:implement',
      'codex:audit',
      'opencode:gate',
    ]);

    const state = readRun(repo, id);
    assert.equal(state.status, 'completed');
    assert.equal(state.stage, 'finalize');
    assert.equal(state.branch, `harness/${id}`);
    assert.equal(state.phases.length, 2);
    for (const ps of state.phases) {
      assert.equal(ps.status, 'approved');
      assert.match(ps.commit, /^[0-9a-f]{40}$/);
    }

    // Branch, commits, clean tree, tracked files.
    assert.equal(git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']), `harness/${id}`);
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.deepEqual(commitSubjects(repo), [
      `harness(${id}): phase 2 - Record second phase`,
      `harness(${id}): phase 1 - Create marker`,
      'initial commit',
    ]);
    const tracked = git(repo, ['ls-files']).split(/\r?\n/);
    assert.ok(tracked.includes('marker.txt'));
    assert.ok(tracked.includes('implementation-log.txt'));
    assert.ok(!tracked.some((f) => f.startsWith('.harness')));
    assert.equal(fs.readFileSync(path.join(repo, 'marker.txt'), 'utf8').trim(), 'good');

    // Artifacts in the run dir.
    const runDir = path.join(repo, '.harness', 'runs', id);
    assert.ok(fs.existsSync(path.join(runDir, 'summary.md')));
    assert.match(
      fs.readFileSync(path.join(runDir, 'summary.md'), 'utf8'),
      /\*\*Status:\*\* completed/,
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(runDir, 'plan', 'final', 'plan.json'), 'utf8')).title,
      'Marker feature plan',
    );
    assert.ok(fs.existsSync(path.join(runDir, 'plan', 'round-01', 'plan-draft.json')));
    assert.ok(fs.existsSync(path.join(runDir, 'plan', 'review-01', 'plan-review.json')));
    const checks = JSON.parse(
      fs.readFileSync(path.join(runDir, 'phases', 'phase-01', 'round-01', 'checks.json'), 'utf8'),
    );
    assert.equal(checks.ok, true);
    assert.equal(checks.commands.length, 1);
    assert.equal(checks.commands[0].ok, true);
    assert.ok(fs.existsSync(path.join(runDir, 'phases', 'phase-01', 'round-01', 'gate', 'gate.json')));
    assert.ok(fs.existsSync(path.join(runDir, 'phases', 'phase-02', 'round-01', 'audit', 'audit.json')));

    // harness status
    const status = await runCli(['status', id, '--repo', repo]);
    assert.equal(status.exitCode, 0, status.stderr);
    const latest = await runCli(['status', '--repo', repo]);
    assert.match(latest.stdout, /Agent calls: 8\/24/);
    assert.match(latest.stdout, /agent-talk\.md/);
    assert.match(status.stdout, new RegExp(`Run ${id} — completed`));
    assert.match(status.stdout, new RegExp(`Branch:\\s+harness/${id}`));
    assert.match(status.stdout, /Plan:\s+Marker feature plan \(2 phase\(s\)\)/);
    assert.match(status.stdout, /Progress: phase 2\/2, round 1\/3/);
    assert.match(status.stdout, /1\. \[approved\] Create marker — 1 round\(s\) commit [0-9a-f]{10}/);
    assert.match(status.stdout, /2\. \[approved\] Record second phase — 1 round\(s\) commit [0-9a-f]{10}/);
    assert.match(status.stdout, /Recent events:/);
    assert.match(status.stdout, /run_completed/);
    assert.doesNotMatch(status.stdout, /Resume with:/);

    // harness runs
    const runs = await runCli(['runs', '--repo', repo]);
    assert.equal(runs.exitCode, 0, runs.stderr);
    assert.ok(runs.stdout.includes(id));
    assert.match(runs.stdout, /completed\s+stage=finalize\s+phase=2\/2\s+round=1\s/);
    assert.ok(runs.stdout.includes('goal: Add the marker feature'));

    // Unknown run ids.
    const missingStatus = await runCli(['status', 'no-such-run', '--repo', repo]);
    assert.equal(missingStatus.exitCode, 1);
    assert.match(missingStatus.stderr, /not found under/);
    const missingResume = await runCli(['resume', 'no-such-run', '--repo', repo]);
    assert.equal(missingResume.exitCode, 1);
    assert.match(missingResume.stderr, /not found under/);

    // Resuming a completed run is a harmless no-op.
    const again = await runCli(['resume', id, '--repo', repo, '--yes'], { env: flow.env });
    assert.equal(again.exitCode, 0, again.stderr);
    assert.match(again.stdout, /already completed/);
    assert.equal(flow.calls().length, 8);
  } finally {
    cleanup();
    flow.cleanup();
  }
});

test('--plan-file skips planning and limit flags are persisted in the run config', async () => {
  const { repo, cleanup } = makeGitRepo();
  const flow = createFlow(repo, {
    scenario: { plan: planOf([phase('Unused planner plan')]) },
  });
  const planFile = path.join(flow.dir, 'approved-plan.json');
  const plan = planOf([phase('Only phase', { acceptance: ['marker.txt contains good'] })], 'Pre-approved plan');
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));
  try {
    const res = await runCli(
      [
        'run',
        'Preapproved run',
        '--repo',
        repo,
        '--config',
        flow.configFile,
        '--yes',
        '--plan-file',
        planFile,
        '--phases',
        '3',
        '--rounds',
        '2',
        '--plan-revisions',
        '1',
      ],
      { env: flow.env },
    );
    assert.equal(res.exitCode, 0, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /using pre-approved plan: Pre-approved plan \(1 phase\(s\)\)/);
    assert.deepEqual(flow.roles(), ['agy:implement', 'codex:audit', 'opencode:gate']);

    const [id] = runIds(repo);
    const state = readRun(repo, id);
    assert.equal(state.status, 'completed');
    assert.deepEqual(state.plan, plan);
    assert.equal(state.config.limits.maxPhases, 3);
    assert.equal(state.config.limits.maxRoundsPerPhase, 2);
    assert.equal(state.config.limits.maxPlanRevisions, 1);

    const status = await runCli(['status', id, '--repo', repo]);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /Progress: phase 1\/1, round 1\/2/);

    // Rejected plan: a scenario plan with 2 phases violates --phases 1, and
    // after the single repair retry the run blocks at the plan stage.
    const flowTwo = createFlow(repo, {
      scenario: { plan: planOf([phase('One'), phase('Two')]) },
    });
    try {
      // Use a fresh repo so the dirty-tree/branch preflight is simple.
      const second = makeGitRepo();
      try {
        const limited = await runCli(
          [
            'run',
            'Too many phases',
            '--repo',
            second.repo,
            '--config',
            flowTwo.configFile,
            '--yes',
            '--phases',
            '1',
          ],
          { env: flowTwo.env },
        );
        assert.equal(limited.exitCode, 2, `${limited.stdout}\n${limited.stderr}`);
        assert.match(slashes(limited.stdout), /blocked at stage "plan"/);
        assert.match(limited.stdout, /at most 1 phases/);
      } finally {
        second.cleanup();
      }
    } finally {
      flowTwo.cleanup();
    }
  } finally {
    cleanup();
    flow.cleanup();
  }
});

test('non-TTY human plan gate pauses (exit 2); resume --yes completes without re-planning; config changes warn', async () => {
  const { repo, cleanup } = makeGitRepo();
  const flow = createFlow(repo, {
    config: { gates: { plan: 'human', commit: 'auto' } },
    scenario: { plan: planOf([phase('Human approved phase')], 'Human gated plan') },
  });
  try {
    const res = await runCli(
      ['run', 'Human gate run', '--repo', repo, '--config', flow.configFile],
      { env: flow.env },
    );
    assert.equal(res.exitCode, 2, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Plan: Human gated plan/);
    assert.match(res.stdout, /Plan reviewer verdict: approve/);
    assert.match(res.stdout, /waiting for human input/);
    assert.match(res.stdout, /Resume with --yes/);
    assert.match(res.stdout, /harness resume \S+ --repo ".*" --yes/);

    const [id] = runIds(repo);
    let state = readRun(repo, id);
    assert.equal(state.status, 'awaiting_human');
    assert.equal(state.stage, 'planGate');
    assert.equal(state.plan, null);
    assert.equal(state.error.reason, 'human-gate');
    assert.deepEqual(flow.roles(), ['opencode:plan', 'codex:planReview']);
    assert.equal(git(repo, ['status', '--porcelain']), '');
    assert.equal(commitSubjects(repo).length, 1);

    const status = await runCli(['status', id, '--repo', repo]);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`Run ${id} — awaiting_human`));
    assert.match(status.stdout, /Resume with: harness resume \S+ --repo "[^"]+" --yes/);

    // Resuming again without a TTY pauses again, with no extra provider calls.
    const paused = await runCli(['resume', id, '--repo', repo], { env: flow.env });
    assert.equal(paused.exitCode, 2, `${paused.stdout}\n${paused.stderr}`);
    assert.match(paused.stdout, /waiting for human input/);
    assert.deepEqual(flow.roles(), ['opencode:plan', 'codex:planReview']);
    assert.equal(readRun(repo, id).status, 'awaiting_human');

    // Edit the config file: resume must warn and keep using the saved run config.
    flow.writeConfig({ gates: { plan: 'human', commit: 'auto' }, limits: { maxPhases: 2 } });
    const resumed = await runCli(
      ['resume', id, '--repo', repo, '--config', flow.configFile, '--yes'],
      { env: flow.env },
    );
    assert.equal(resumed.exitCode, 0, `${resumed.stdout}\n${resumed.stderr}`);
    assert.match(resumed.stdout, /differs from the config saved with run/);
    assert.match(resumed.stdout, /Done — run \S+ completed/);

    state = readRun(repo, id);
    assert.equal(state.status, 'completed');
    assert.equal(state.plan.title, 'Human gated plan');
    assert.equal(state.config.limits.maxPhases, 6, 'saved run config is used, not the edited file');
    assert.deepEqual(flow.roles(), [
      'opencode:plan',
      'codex:planReview',
      'agy:implement',
      'codex:audit',
      'opencode:gate',
    ]);
    assert.equal(commitSubjects(repo).length, 2);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  } finally {
    cleanup();
    flow.cleanup();
  }
});

test('blocked run exits 2; resume refuses exhausted rounds; wrong-branch guard; --extra-rounds completes', async () => {
  const { repo, branch, cleanup } = makeGitRepo();
  const flow = createFlow(repo, {
    config: { limits: { maxRoundsPerPhase: 1 } },
    scenario: {
      plan: planOf([phase('Gate retry phase')]),
      gate: ['reject', 'approve'],
    },
  });
  try {
    const res = await runCli(
      ['run', 'Gate retry run', '--repo', repo, '--config', flow.configFile, '--yes'],
      { env: flow.env },
    );
    assert.equal(res.exitCode, 2, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /Run \S+ is blocked at stage "gate"/);
    assert.match(slashes(res.stdout), /artifacts: .*phases\/phase-01\/round-01/);
    assert.match(res.stdout, /harness resume \S+ --repo "[^"]+" --extra-rounds 2/);

    const [id] = runIds(repo);
    let state = readRun(repo, id);
    assert.equal(state.status, 'blocked');
    assert.equal(state.stage, 'gate');
    assert.equal(state.round, 1);
    assert.equal(state.maxRoundsPerPhase, 1);
    assert.deepEqual(
      state.phases[0].rounds.map((r) => r.gateDecision),
      ['reject'],
    );
    assert.equal(state.feedback.source, 'gate');
    assert.equal(commitSubjects(repo).length, 1);

    // harness status on a blocked run shows the error + resume command.
    const status = await runCli(['status', id, '--repo', repo]);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, new RegExp(`Run ${id} — blocked`));
    assert.match(status.stdout, /Stage:\s+gate/);
    assert.match(status.stdout, /Error:\s+.*rejected by the gate/);
    assert.match(slashes(status.stdout), /Artifacts: .*phases\/phase-01\/round-01/);
    assert.match(status.stdout, /1\. \[blocked\] Gate retry phase — 1 round\(s\)/);
    assert.match(status.stdout, /Resume with: harness resume \S+ --repo "[^"]+" --extra-rounds 2/);

    // Without --extra-rounds the resume is refused without calling providers.
    const callsBefore = flow.calls().length;
    const refused = await runCli(['resume', id, '--repo', repo, '--yes'], { env: flow.env });
    assert.equal(refused.exitCode, 2, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stdout, /No rounds left for phase 1 \(round 1 of 1\)/);
    assert.equal(flow.calls().length, callsBefore);
    state = readRun(repo, id);
    assert.equal(state.status, 'blocked');
    assert.equal(state.round, 1);
    const events = readEvents(path.join(repo, '.harness', 'runs', id));
    assert.equal(events.at(-1).type, 'resume_refused');

    // Wrong branch guard.
    git(repo, ['switch', branch]);
    const wrong = await runCli(
      ['resume', id, '--repo', repo, '--yes', '--extra-rounds', '1'],
      { env: flow.env },
    );
    assert.equal(wrong.exitCode, 1);
    assert.match(wrong.stderr, new RegExp(`expects "harness/${id}"`));
    assert.match(wrong.stderr, /git -C .* switch harness\//);
    assert.equal(flow.calls().length, callsBefore);
    assert.equal(readRun(repo, id).status, 'blocked');

    // Back on the run branch with one extra round: the run completes.
    git(repo, ['switch', `harness/${id}`]);
    const resumed = await runCli(
      ['resume', id, '--repo', repo, '--yes', '--extra-rounds', '1'],
      { env: flow.env },
    );
    assert.equal(resumed.exitCode, 0, `${resumed.stdout}\n${resumed.stderr}`);
    assert.match(resumed.stdout, /at stage implement/);
    assert.match(resumed.stdout, /Done — run \S+ completed/);

    state = readRun(repo, id);
    assert.equal(state.status, 'completed');
    assert.equal(state.maxRoundsPerPhase, 2);
    assert.equal(state.round, 2);
    assert.deepEqual(
      state.phases[0].rounds.map((r) => [r.round, r.gateDecision]),
      [
        [1, 'reject'],
        [2, 'approve'],
      ],
    );
    assert.deepEqual(flow.roles(), [
      'opencode:plan',
      'codex:planReview',
      'agy:implement',
      'codex:audit',
      'opencode:gate',
      'agy:implement',
      'codex:audit',
      'opencode:gate',
    ]);
    assert.equal(commitSubjects(repo).length, 2);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  } finally {
    cleanup();
    flow.cleanup();
  }
});

test('missing provider binary blocks with an install hint and exit code 2', async () => {
  const { repo, cleanup } = makeGitRepo();
  const flow = createFlow(repo, {
    config: { providers: { antigravity: { command: 'harness-no-such-agy-binary' } } },
    scenario: { plan: planOf([phase('Blocked on missing agy')]) },
  });
  try {
    const res = await runCli(
      ['run', 'Missing implementer binary', '--repo', repo, '--config', flow.configFile, '--yes'],
      { env: flow.env },
    );
    assert.equal(res.exitCode, 2, `${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /blocked at stage "implement"/);
    assert.match(res.stdout, /Antigravity CLI command 'harness-no-such-agy-binary' was not found/);
    assert.match(res.stdout, /irm https:\/\/antigravity\.google\/cli\/install\.ps1/);

    const [id] = runIds(repo);
    const state = readRun(repo, id);
    assert.equal(state.status, 'blocked');
    assert.equal(state.stage, 'implement');
    assert.equal(state.error.stage, 'implement');
    assert.match(state.error.message, /Antigravity CLI command/);
    assert.deepEqual(flow.roles(), ['opencode:plan', 'codex:planReview']);
    assert.equal(commitSubjects(repo).length, 1);
  } finally {
    cleanup();
    flow.cleanup();
  }
});

test('init writes the example config; doctor reports readiness with fake providers; runs handles empty state', async () => {
  const { repo, cleanup } = makeGitRepo();
  const flow = createFlow(repo);
  try {
    const emptyRuns = await runCli(['runs', '--repo', repo]);
    assert.equal(emptyRuns.exitCode, 0, emptyRuns.stderr);
    assert.match(emptyRuns.stdout, /No runs found under/);

    const init = await runCli(['init', '--repo', repo]);
    assert.equal(init.exitCode, 0, init.stderr);
    const cfgFile = path.join(repo, 'harness.config.json');
    assert.ok(fs.existsSync(cfgFile));
    const written = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.deepEqual(written.roles.planner, {
      provider: 'opencode',
      agent: 'plan',
      model: 'opencode/deepseek-v4.1-flash-free',
    });
    assert.deepEqual(written.roles.implementer, { provider: 'antigravity', model: null });
    assert.equal(written.gates.plan, 'human');
    assert.equal(written.limits.maxRoundsPerPhase, 3);
    assert.equal(written.providers.opencode.command, 'opencode');
    assert.match(init.stdout, /Wrote .*harness\.config\.json/);
    assert.match(init.stdout, /irm https:\/\/antigravity\.google\/cli\/install\.ps1/);
    assert.match(init.stdout, /harness doctor/);
    assert.match(init.stdout, /harness run "your goal"/);

    const initAgain = await runCli(['init', '--repo', repo]);
    assert.equal(initAgain.exitCode, 1);
    assert.match(initAgain.stderr, /already exists/);
    assert.match(initAgain.stderr, /--force/);

    fs.writeFileSync(cfgFile, '{"changed": true}\n');
    const forced = await runCli(['init', '--repo', repo, '--force']);
    assert.equal(forced.exitCode, 0, forced.stderr);
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).gates.plan, 'human');

    // Untracked config = 1 warning, but all provider shims resolve.
    const dirtyDoctor = await runCli(['doctor', '--repo', repo, '--config', flow.configFile]);
    assert.equal(dirtyDoctor.exitCode, 0, dirtyDoctor.stdout + dirtyDoctor.stderr);
    assert.match(dirtyDoctor.stdout, /1 uncommitted change/);
    assert.match(dirtyDoctor.stdout, /Ready \(1 warning\)\./);

    git(repo, ['add', 'harness.config.json']);
    git(repo, ['commit', '-q', '-m', 'add harness config']);
    const doctor = await runCli(['doctor', '--repo', repo, '--config', flow.configFile]);
    assert.equal(doctor.exitCode, 0, doctor.stdout + doctor.stderr);
    assert.match(doctor.stdout, /opencode: opencode fake-flow 9\.9\.9/);
    assert.match(doctor.stdout, /codex: codex fake-flow 9\.9\.9/);
    assert.match(doctor.stdout, /antigravity: agy fake-flow 9\.9\.9/);
    assert.match(doctor.stdout, /git repo clean on branch/);
    assert.match(doctor.stdout, /Ready\./);

    // Broken config makes doctor fail with exit code 1.
    const broken = path.join(flow.dir, 'broken.json');
    fs.writeFileSync(broken, '{"gates":{"plan":"sometimes"}}');
    const bad = await runCli(['doctor', '--repo', repo, '--config', broken]);
    assert.equal(bad.exitCode, 1);
    assert.match(bad.stdout, /Invalid harness config/);
    assert.match(bad.stdout, /gates\.plan/);
    assert.match(bad.stdout, /1 check failed/);
  } finally {
    cleanup();
    flow.cleanup();
  }
});

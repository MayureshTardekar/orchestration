import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatDoctorReport, runDoctor } from '../src/doctor.js';
import { spawnCommand } from '../src/exec.js';
import { fakeCli, makeTempDir, removeDir } from '../test-utils/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const binPath = path.join(here, '..', 'bin', 'harness.js');

async function makeGitRepo() {
  const repo = makeTempDir('harness-doctor-repo-');
  await spawnCommand('git', ['-C', repo, 'init'], { timeoutMs: 15000 });
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  await spawnCommand('git', ['-C', repo, 'add', '-A'], { timeoutMs: 15000 });
  const commit = await spawnCommand(
    'git',
    ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'],
    { timeoutMs: 15000 },
  );
  assert.equal(commit.ok, true, `git commit failed: ${commit.stderr}`);
  return repo;
}

function writeConfig(dir, providers) {
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ providers }));
  return file;
}

test('doctor reports all providers ok with fake CLIs and checks a clean git repo', async () => {
  const repo = await makeGitRepo();
  const cfgDir = makeTempDir('harness-doctor-cfg-');
  try {
    const configPath = writeConfig(cfgDir, {
      opencode: { command: fakeCli('opencode', 'opencode-ok'), extraArgs: [] },
      codex: { command: fakeCli('codex', 'codex-ok'), extraArgs: [] },
      antigravity: { command: fakeCli('agy', 'agy-ok'), mode: 'auto', skipPermissions: false, extraArgs: [] },
    });
    const report = await runDoctor({ repo, configPath });
    assert.equal(report.ok, true, formatDoctorReport(report));
    const providerChecks = report.checks.filter((c) => c.area === 'provider');
    assert.equal(providerChecks.length, 3);
    for (const c of providerChecks) assert.equal(c.level, 'ok', c.message);
    assert.ok(providerChecks.every((c) => /version 9\.9\.9/.test(c.message)));
    const repoCheck = report.checks.find((c) => c.area === 'repo');
    assert.equal(repoCheck.level, 'ok');
    assert.match(repoCheck.message, /clean on branch/);
    const rolesCheck = report.checks.find((c) => c.area === 'roles');
    assert.match(rolesCheck.message, /planner→opencode/);
    assert.match(rolesCheck.message, /implementer→antigravity/);
    assert.match(rolesCheck.message, /auditor→codex/);

    const rendered = formatDoctorReport(report);
    assert.match(rendered, /✓ opencode/);
    assert.match(rendered, /Ready\./);

    // CLI end-to-end
    const cli = await spawnCommand(process.execPath, [binPath, 'doctor', '--repo', repo, '--config', configPath], {
      timeoutMs: 30000,
    });
    assert.equal(cli.ok, true, cli.stderr + cli.stdout);
    assert.match(cli.stdout, /✓ codex: codex-ok version 9\.9\.9/);
    assert.match(cli.stdout, /Ready\./);
  } finally {
    removeDir(repo);
    removeDir(cfgDir);
  }
});

test('doctor fails with install hint when a provider binary is missing', async () => {
  const repo = await makeGitRepo();
  const cfgDir = makeTempDir('harness-doctor-cfg-');
  try {
    const configPath = writeConfig(cfgDir, {
      opencode: { command: fakeCli('opencode', 'opencode-ok'), extraArgs: [] },
      codex: { command: fakeCli('codex', 'codex-ok'), extraArgs: [] },
      antigravity: { command: 'definitely-missing-agy-xyz', mode: 'auto', skipPermissions: false, extraArgs: [] },
    });
    const report = await runDoctor({ repo, configPath });
    assert.equal(report.ok, false);
    const agy = report.checks.find((c) => c.message.includes('antigravity:'));
    assert.equal(agy.level, 'fail');
    assert.match(agy.hint, /antigravity\.google\/cli\/install\.ps1/);
    const rendered = formatDoctorReport(report);
    assert.match(
      rendered,
      /✗ antigravity: command 'definitely-missing-agy-xyz' not found on PATH \(needed by implementer\)/,
    );
    assert.match(rendered, /1 check failed/);
  } finally {
    removeDir(repo);
    removeDir(cfgDir);
  }
});

test('doctor only warns when a missing provider binary is not used by any role', async () => {
  const repo = await makeGitRepo();
  const cfgDir = makeTempDir('harness-doctor-cfg-');
  try {
    // Swap the implementer to codex, like the Phase 5 stand-in run; agy is not installed.
    const file = path.join(cfgDir, 'config.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        roles: { implementer: { provider: 'codex', model: null } },
        providers: {
          opencode: { command: fakeCli('opencode', 'opencode-ok'), extraArgs: [] },
          codex: { command: fakeCli('codex', 'codex-ok'), extraArgs: [] },
          antigravity: { command: 'definitely-missing-agy-xyz', mode: 'auto', skipPermissions: false, extraArgs: [] },
        },
      }),
    );
    const report = await runDoctor({ repo, configPath: file });
    assert.equal(report.ok, true, formatDoctorReport(report));
    const agy = report.checks.find((c) => c.message.includes('antigravity:'));
    assert.equal(agy.level, 'warn');
    assert.match(agy.message, /not used by any role in this config/);
    assert.match(agy.hint, /antigravity\.google\/cli\/install\.ps1/);
    const rendered = formatDoctorReport(report);
    assert.match(rendered, /! antigravity: command 'definitely-missing-agy-xyz' not found/);
    assert.match(rendered, /Ready \(1 warning\)\./);
  } finally {
    removeDir(repo);
    removeDir(cfgDir);
  }
});

test('doctor reports invalid config and dirty/non-git repos', async () => {
  const repo = await makeGitRepo();
  const cfgDir = makeTempDir('harness-doctor-cfg-');
  const plainDir = makeTempDir('harness-doctor-plain-');
  try {
    const badConfig = path.join(cfgDir, 'bad.json');
    fs.writeFileSync(badConfig, JSON.stringify({ roles: { planner: { provider: 'claude' } } }));
    const report = await runDoctor({ repo, configPath: badConfig });
    assert.equal(report.ok, false);
    const cfg = report.checks.find((c) => c.area === 'config');
    assert.equal(cfg.level, 'fail');
    assert.match(cfg.message, /roles\.planner\.provider/);
    assert.equal(report.checks.filter((c) => c.area === 'provider').length, 0);

    // Dirty repo warning only (not a failure) — use a valid config with all fake providers.
    const goodConfig = writeConfig(cfgDir, {
      opencode: { command: fakeCli('opencode', 'opencode-ok'), extraArgs: [] },
      codex: { command: fakeCli('codex', 'codex-ok'), extraArgs: [] },
      antigravity: { command: fakeCli('agy', 'agy-ok'), mode: 'auto', skipPermissions: false, extraArgs: [] },
    });
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
    const dirtyReport = await runDoctor({ repo, configPath: goodConfig });
    assert.equal(dirtyReport.ok, true);
    const repoCheck = dirtyReport.checks.find((c) => c.area === 'repo');
    assert.equal(repoCheck.level, 'warn');
    assert.match(repoCheck.message, /1 uncommitted change/);

    // Non-git dir → warning, still ok overall.
    const plainReport = await runDoctor({ repo: plainDir, configPath: goodConfig });
    const plainCheck = plainReport.checks.find((c) => c.area === 'repo');
    assert.equal(plainCheck.level, 'warn');
    assert.match(plainCheck.message, /not a git repository/);
  } finally {
    removeDir(repo);
    removeDir(cfgDir);
    removeDir(plainDir);
  }
});

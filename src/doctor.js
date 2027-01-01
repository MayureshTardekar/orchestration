import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { PROVIDERS, ROLE_NAMES } from './defaults.js';
import { resolveCommand, spawnCommand } from './exec.js';

export const INSTALL_HINTS = {
  opencode: 'Install: npm i -g opencode-ai — then run `opencode` once to configure a model/provider.',
  codex: 'Install: npm i -g @openai/codex — then run `codex login` once.',
  antigravity:
    'Install (PowerShell): irm https://antigravity.google/cli/install.ps1 | iex — then run `agy` once interactively to sign in.',
};

function firstLine(text) {
  return (
    String(text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)[0] || ''
  );
}

function add(checks, level, area, message, hint = null) {
  checks.push({ level, area, message, hint });
}

async function checkGitRepo(checks, repo) {
  const gitDir = path.join(repo, '.git');
  if (!fs.existsSync(repo)) {
    add(checks, 'warn', 'repo', `Target repo does not exist: ${repo}`);
    return;
  }
  const inside = await spawnCommand('git', ['-C', repo, 'rev-parse', '--is-inside-work-tree'], {
    timeoutMs: 15000,
  });
  if (!inside.ok || firstLine(inside.stdout) !== 'true') {
    add(
      checks,
      'warn',
      'repo',
      `${repo} is not a git repository`,
      '`harness run` needs a git repo with at least one commit. Run `git init` and commit something first.',
    );
    return;
  }
  const head = await spawnCommand('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD'], {
    timeoutMs: 15000,
  });
  if (!head.ok) {
    add(
      checks,
      'warn',
      'repo',
      `${repo} has no commits yet`,
      'Make an initial commit before running the harness.',
    );
    return;
  }
  const status = await spawnCommand('git', ['-C', repo, 'status', '--porcelain'], {
    timeoutMs: 15000,
  });
  const dirty = (status.stdout || '').trim();
  if (status.ok && dirty) {
    const count = dirty.split(/\r?\n/).filter(Boolean).length;
    add(
      checks,
      'warn',
      'repo',
      `${repo} has ${count} uncommitted change(s)`,
      '`harness run` refuses to start on a dirty working tree. Commit or stash them first.',
    );
  } else if (status.ok) {
    const branch = await spawnCommand(
      'git',
      ['-C', repo, 'rev-parse', '--abbrev-ref', 'HEAD'],
      { timeoutMs: 15000 },
    );
    add(checks, 'ok', 'repo', `git repo clean on branch ${firstLine(branch.stdout) || '?'} (${repo})`);
  } else {
    add(checks, 'warn', 'repo', `Could not read git status for ${repo}: ${firstLine(status.stderr)}`);
  }
}

/**
 * Run environment diagnostics.
 * @param {{repo?: string, configPath?: string, cwd?: string}} [options]
 * @returns {Promise<{ok: boolean, checks: Array<{level:string, area:string, message:string, hint:string|null}>, repo: string}>}
 */
export async function runDoctor({ repo, configPath, cwd = process.cwd() } = {}) {
  const checks = [];
  const targetRepo = path.resolve(cwd, repo || '.');

  // Node
  const nodeVersion = process.versions.node;
  const nodeMajor = Number(nodeVersion.split('.')[0]);
  if (nodeMajor >= 22) add(checks, 'ok', 'node', `Node.js v${nodeVersion}`);
  else add(checks, 'fail', 'node', `Node.js v${nodeVersion} is too old`, 'Install Node.js 22 or newer.');

  // Git
  const git = await spawnCommand('git', ['--version'], { timeoutMs: 15000 });
  if (git.ok) add(checks, 'ok', 'git', firstLine(git.stdout) || 'git available');
  else add(checks, 'fail', 'git', 'git was not found on PATH', 'Install Git: https://git-scm.com/downloads');

  // Config
  let config = null;
  try {
    const loaded = loadConfig({ repo: targetRepo, configPath, cwd });
    config = loaded.config;
    add(
      checks,
      'ok',
      'config',
      loaded.source ? `config loaded from ${loaded.source}` : 'config: built-in defaults',
    );
  } catch (err) {
    add(checks, 'fail', 'config', err.message);
  }

  // Providers
  if (config) {
    for (const name of PROVIDERS) {
      const provider = config.providers[name];
      const command = provider.command;
      const resolved = resolveCommand(command, process.env, cwd);
      const usedBy = ROLE_NAMES.filter((role) => config.roles[role]?.provider === name);
      if (!resolved) {
        // Missing binaries only fail the doctor when a role actually needs them;
        // an unused provider (e.g. implementer swapped from agy to codex) is a warning.
        add(
          checks,
          usedBy.length > 0 ? 'fail' : 'warn',
          'provider',
          usedBy.length > 0
            ? `${name}: command '${command}' not found on PATH (needed by ${usedBy.join(', ')})`
            : `${name}: command '${command}' not found on PATH (not used by any role in this config)`,
          INSTALL_HINTS[name],
        );
        continue;
      }
      const version = await spawnCommand(command, ['--version'], { timeoutMs: 20000, cwd });
      const versionLine = firstLine(version.stdout) || firstLine(version.stderr);
      if (version.ok) {
        add(checks, 'ok', 'provider', `${name}: ${versionLine || 'available'} (${resolved})`);
      } else {
        add(
          checks,
          'warn',
          'provider',
          `${name}: found at ${resolved}, but \`${command} --version\` failed`,
          firstLine(version.stderr) || version.error || 'The binary exists but may not be usable.',
        );
      }
    }

    // Role routing summary
    const routing = ROLE_NAMES.map((role) => {
      const r = config.roles[role];
      const extras = [r.agent ? `agent ${r.agent}` : null, r.model ? `model ${r.model}` : 'default model']
        .filter(Boolean)
        .join(', ');
      return `${role}→${r.provider} (${extras})`;
    }).join('; ');
    add(checks, 'info', 'roles', routing);

    if (config.roles.implementer.provider === 'antigravity') {
      add(
        checks,
        'info',
        'antigravity',
        'headless `agy` needs cached credentials from one interactive login. If a run reports "not signed in", run `agy` once in a terminal.',
      );
    }
  }

  // Target repo
  await checkGitRepo(checks, targetRepo);

  const ok = !checks.some((c) => c.level === 'fail');
  return { ok, checks, repo: targetRepo };
}

const SYMBOLS = { ok: '✓', fail: '✗', warn: '!', info: '·' };

export function formatDoctorReport(report) {
  const lines = ['harness doctor'];
  for (const c of report.checks) {
    const sym = SYMBOLS[c.level] || '·';
    lines.push(`${sym} ${c.message}`);
    if (c.hint) lines.push(`    → ${c.hint}`);
  }
  const fails = report.checks.filter((c) => c.level === 'fail').length;
  const warns = report.checks.filter((c) => c.level === 'warn').length;
  lines.push('');
  lines.push(
    fails === 0
      ? `Ready${warns ? ` (${warns} warning${warns === 1 ? '' : 's'})` : ''}.`
      : `${fails} check${fails === 1 ? '' : 's'} failed${warns ? `, ${warns} warning${warns === 1 ? '' : 's'}` : ''}. Fix the ✗ items above.`,
  );
  return lines.join('\n');
}

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnCommand } from './exec.js';
import { ensureDir, truncateHead } from './util.js';

const GIT_TIMEOUT_MS = 60_000;

async function runGit(repo, args, options = {}) {
  const res = await spawnCommand('git', ['-C', repo, ...args], {
    timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS,
    env: { GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) },
  });
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    stdout: (res.stdout || '').trimEnd(),
    stderr: (res.stderr || '').trim(),
    error: res.error || null,
    timedOut: res.timedOut,
  };
}

export { runGit };

/** True when `repo` exists and is inside a git work tree. */
export async function isGitRepo(repo) {
  if (!repo || !fs.existsSync(repo)) return false;
  const res = await runGit(repo, ['rev-parse', '--is-inside-work-tree']);
  return res.ok && res.stdout.trim() === 'true';
}

/** Absolute path of the repository root, or null when not a git repo. */
export async function gitRoot(repo) {
  const res = await runGit(repo, ['rev-parse', '--show-toplevel']);
  if (!res.ok || !res.stdout.trim()) return null;
  return path.resolve(res.stdout.trim());
}

/** Full SHA of HEAD, or null when the repo has no commits. */
export async function headCommit(repo) {
  const res = await runGit(repo, ['rev-parse', '--verify', 'HEAD']);
  return res.ok && /^[0-9a-f]{7,64}$/i.test(res.stdout.trim()) ? res.stdout.trim() : null;
}

/** Current branch name (e.g. "main"); returns "HEAD" when detached. */
export async function currentBranch(repo) {
  const res = await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return res.ok ? res.stdout.trim() : null;
}

/**
 * Parse `git status --porcelain` output.
 * @returns {{clean: boolean, entries: Array<{status: string, path: string}>}}
 */
export function parseStatus(porcelain) {
  const entries = [];
  for (const rawLine of String(porcelain ?? '').split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    const status = rawLine.slice(0, 2);
    let file = rawLine.slice(3).trim();
    // Renames look like "old -> new"; keep the new path.
    const arrow = file.indexOf(' -> ');
    if (arrow !== -1) file = file.slice(arrow + 4);
    file = file.replace(/^"|"$/g, '');
    entries.push({ status, path: file });
  }
  return { clean: entries.length === 0, entries };
}

/** Working tree status. If git fails, returns `{clean:false, entries:[], error}`. */
export async function repoStatus(repo) {
  const res = await runGit(repo, ['status', '--porcelain']);
  if (!res.ok) {
    return { clean: false, entries: [], error: res.stderr || res.error || 'git status failed' };
  }
  return parseStatus(res.stdout);
}

/** True if a local branch ref exists. */
export async function branchExists(repo, branch) {
  const res = await runGit(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
  return res.ok;
}

/** Create and switch to a new branch. */
export async function createBranch(repo, branch) {
  if (await branchExists(repo, branch)) {
    return {
      ok: false,
      error: `Branch ${branch} already exists. Pick a new goal (new run id) or delete the branch first.`,
    };
  }
  const res = await runGit(repo, ['switch', '-c', branch]);
  if (!res.ok) {
    return { ok: false, error: res.stderr || res.error || `Could not create branch ${branch}` };
  }
  return { ok: true, branch };
}

/** Switch to an existing branch. */
export async function switchBranch(repo, branch) {
  const res = await runGit(repo, ['switch', branch]);
  if (!res.ok) return { ok: false, error: res.stderr || res.error || `Could not switch to ${branch}` };
  return { ok: true };
}

/**
 * Resolve the `.git` directory (works for worktrees too; `--git-dir` can be
 * relative to the repo, so resolve against `repo`).
 */
export async function gitDir(repo) {
  const res = await runGit(repo, ['rev-parse', '--git-dir']);
  if (!res.ok || !res.stdout.trim()) return null;
  return path.resolve(repo, res.stdout.trim());
}

/**
 * Add a line pattern (e.g. ".harness/") to `<gitDir>/info/exclude` if missing.
 * Local-only: never committed, never dirties `git status`.
 */
export async function addExclude(repo, pattern = '.harness/') {
  const result = await runGit(repo, ['rev-parse', '--git-path', 'info/exclude']);
  if (!result.ok) return { ok: false, error: 'Could not resolve git exclude file' };
  const excludeFile = path.resolve(repo, result.stdout);
  ensureDir(path.dirname(excludeFile));
  let content = '';
  try {
    content = fs.readFileSync(excludeFile, 'utf8');
  } catch {
    content = '';
  }
  const lines = content.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(pattern)) return { ok: true, file: excludeFile, added: false };
  const needsNewline = content.length > 0 && !content.endsWith('\n');
  fs.writeFileSync(excludeFile, `${content}${needsNewline ? '\n' : ''}${pattern}\n`);
  return { ok: true, file: excludeFile, added: true };
}

/** `git diff --stat HEAD` (staged + unstaged changes to tracked files). */
export async function diffStat(repo) {
  const res = await runGit(repo, ['diff', '--stat', 'HEAD']);
  return res.ok ? res.stdout : '';
}

/** `git diff --name-status HEAD`. */
export async function diffNameStatus(repo) {
  const res = await runGit(repo, ['diff', '--name-status', 'HEAD']);
  return res.ok ? res.stdout : '';
}

/** Truncated `git diff HEAD` text (for briefs/logs, not for huge repos). */
export async function diffText(repo, { maxChars = 20000 } = {}) {
  const res = await runGit(repo, ['diff', 'HEAD'], { timeoutMs: 120_000 });
  if (!res.ok) return '';
  return truncateHead(res.stdout, maxChars);
}

/** Untracked files (ignored files such as `.harness/` are excluded by git). */
export async function untrackedFiles(repo) {
  const res = await runGit(repo, ['ls-files', '--others', '--exclude-standard']);
  if (!res.ok) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

/**
 * Compact summary of the uncommitted changes relative to HEAD: diff stat,
 * name-status and untracked files. Used in audit/gate briefs and summaries.
 */
export async function changesSummary(repo) {
  const [stat, nameStatus, untracked] = await Promise.all([
    diffStat(repo),
    diffNameStatus(repo),
    untrackedFiles(repo),
  ]);
  const sections = [];
  sections.push(stat.trim() ? stat.trim() : '(no tracked changes)');
  if (nameStatus.trim()) {
    sections.push('');
    sections.push('## Changed files (name-status)');
    sections.push(nameStatus.trim());
  }
  if (untracked.length > 0) {
    sections.push('');
    sections.push('## Untracked files (not yet added)');
    for (const file of untracked) sections.push(`A\t${file}`);
  }
  return sections.join('\n');
}

// Snapshot the complete proposed commit including new files without staging
// anything in the user's index. Git handles modes, attributes and line endings.
export async function reviewTree(repo) {
  const dir = await gitDir(repo);
  if (!dir) throw new Error('Cannot find the Git index');
  const index = path.join(dir, 'harness-' + randomUUID());
  async function run(args) {
    const result = await runGit(repo, args, { env: { GIT_INDEX_FILE: index } });
    if (!result.ok) throw new Error(result.stderr || result.error || 'Cannot snapshot changes');
    return result.stdout;
  }
  try {
    await run(['read-tree', 'HEAD']);
    await run(['add', '-A']);
    const tree = await run(['write-tree']);
    return { tree };
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export async function matchesBase(repo, { branch, head }) {
  const [actual, commit] = await Promise.all([currentBranch(repo), headCommit(repo)]);
  return actual === branch && commit === head;
}

/**
 * Stage everything (respecting .gitignore / info/exclude) and commit.
 * @returns {{ok: boolean, commit?: string, error?: string}}
 */
export async function commitAll(repo, message, expected) {
  if (expected && !(await matchesBase(repo, expected))) {
    return { ok: false, error: 'Branch or HEAD changed before staging' };
  }
  const add = await runGit(repo, ['add', '-A']);
  if (!add.ok) {
    return { ok: false, error: `git add -A failed: ${add.stderr || add.error}` };
  }
  if (expected) {
    const staged = await runGit(repo, ['write-tree']);
    if (!staged.ok || staged.stdout !== expected.tree || !(await matchesBase(repo, expected))) {
      return { ok: false, error: 'Branch, HEAD or staged files changed before commit. Inspect the index.' };
    }
  }
  const commit = await runGit(repo, ['commit', '-m', message]);
  if (!commit.ok) {
    const detail = commit.stderr || commit.error || 'git commit failed';
    const hint = /Author identity unknown|unable to auto-detect email|Please tell me who you are/i.test(detail)
      ? '\nHint: configure git identity first: git config user.name "You" && git config user.email "you@example.com"'
      : '';
    return {
      ok: false,
      error: `git commit failed: ${detail.includes('\n') ? detail.split('\n').slice(0, 4).join('\n') : detail}${hint}`,
    };
  }
  const sha = await headCommit(repo);
  return { ok: true, commit: sha };
}

/** Short one-line log between two commits (or HEAD~n..HEAD). */
export async function logOneline(repo, range = '-10') {
  const res = await runGit(repo, ['log', '--oneline', range]);
  return res.ok ? res.stdout : '';
}

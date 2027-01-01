import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === 'win32';

export function makeTempDir(prefix = 'harness-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* best effort cleanup */
  }
}

export const echoCliPath = path.join(here, 'echo-cli.js');
const fakeCliScript = path.join(here, 'fake-cli.js');

const shimDir = makeTempDir('harness-fake-cli-');
process.on('exit', () => removeDir(shimDir));

/**
 * Create (or reuse) an executable shim for the fake provider CLI.
 * @param {string} provider e.g. "opencode" | "codex" | "agy"
 * @param {string} scenario e.g. "opencode-ok" | "codex-ok" | "agy-ok"
 * @returns {string} absolute path to the shim
 */
export function fakeCli(provider, scenario) {
  const file = path.join(shimDir, `${provider}-${scenario}${isWin ? '.cmd' : '.sh'}`);
  if (!fs.existsSync(file)) {
    const content = isWin
      ? `@echo off\r\n"${process.execPath}" "${fakeCliScript}" ${scenario} %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakeCliScript}" ${scenario} "$@"\n`;
    fs.writeFileSync(file, content);
    if (!isWin) fs.chmodSync(file, 0o755);
  }
  return file;
}

/**
 * Prepare a temp "target repo" with a brief file and a stage dir.
 */
/** Run a git command in a test repo synchronously and return trimmed stdout. */
export function git(repo, args = [], opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env || {}) },
  }).trim();
}

/**
 * Create a temp git repo with an initial commit.
 * @param {{label?: string, files?: Record<string, string>}} [options]
 * @returns {{repo: string, branch: string, commit: string, cleanup: () => void}}
 */
export function makeGitRepo({ label = 'repo', files = { 'README.md': '# Test repo\n' } } = {}) {
  const repo = makeTempDir(`harness-${label}-`);
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.name', 'Harness Test']);
  git(repo, ['config', 'user.email', 'harness@example.test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'initial commit']);
  const branch = git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const commit = git(repo, ['rev-parse', 'HEAD']);
  return { repo, branch, commit, cleanup: () => removeDir(repo) };
}

export function makeStage(label = 'run') {
  const repo = makeTempDir('harness-repo-');
  const stageDir = path.join(repo, '.harness', 'runs', label, 'stage');
  const briefPath = path.join(repo, '.harness', 'runs', label, 'brief.md');
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(path.dirname(briefPath), { recursive: true });
  fs.writeFileSync(briefPath, '# Task brief\nDo the thing.\n');
  return { repo, stageDir, briefPath, cleanup: () => removeDir(repo) };
}

import fs from 'node:fs';
import path from 'node:path';
import { spawnCommand } from '../exec.js';
import { ensureDir, formatDuration } from '../util.js';
import {
  baseResult,
  errorMessage,
  notFoundHint,
  pointerPrompt,
  saveProviderLogs,
  tailLines,
} from './common.js';

const INSTALL_HINT = 'Install it (npm i -g @openai/codex) and run `codex login` once.';

/**
 * Codex adapter — PLAN.md §7.2
 *   codex exec --sandbox <read-only|workspace-write> --color never --ephemeral
 *              -C <repo> [-m model] [--output-schema schema] -o <last.txt> -
 *
 * Prompt goes to stdin; the final message is read from `-o <file>`.
 */
export async function runCodex(req) {
  const {
    repo,
    providerConfig = {},
    roleConfig = {},
    briefPath,
    stageDir,
    schemaPath,
    timeoutMs,
    write = false,
  } = req;
  const command = providerConfig.command || 'codex';
  const pointer = req.briefPointer || pointerPrompt(repo, briefPath);

  ensureDir(stageDir);
  const lastMessagePath = path.join(stageDir, 'codex.last.txt');
  try {
    fs.rmSync(lastMessagePath, { force: true });
  } catch {
    /* ignore */
  }

  const sandbox = write ? 'workspace-write' : 'read-only';
  const args = [
    'exec',
    '--sandbox',
    sandbox,
    '--color',
    'never',
    '--ephemeral',
    '--skip-git-repo-check',
    // Non-interactive runs must never wait on (or fail) approval prompts.
    '-c',
    'approval_policy="never"',
    '-C',
    repo,
  ];
  if (roleConfig.model) args.push('-m', roleConfig.model);
  if (schemaPath) args.push('--output-schema', schemaPath);
  args.push('-o', lastMessagePath);
  if (Array.isArray(roleConfig.extraArgs)) args.push(...roleConfig.extraArgs);
  if (Array.isArray(providerConfig.extraArgs)) args.push(...providerConfig.extraArgs);
  args.push('-');

  const stdin = `${pointer}\n\nThe full task brief is at: ${path.resolve(briefPath)}\nRead it first and follow it exactly.`;

  const res = await spawnCommand(command, args, {
    cwd: repo,
    stdin,
    timeoutMs,
  });

  const result = baseResult('codex', res);
  const logs = saveProviderLogs(stageDir, 'codex', res);
  result.stdoutPath = logs.stdoutPath;
  result.stderrPath = logs.stderrPath;
  result.stderrTail = tailLines(res.stderr);

  if (res.notFound) {
    result.error = notFoundHint('codex', command, INSTALL_HINT);
    return result;
  }

  let finalText = '';
  try {
    if (fs.existsSync(lastMessagePath)) {
      finalText = fs.readFileSync(lastMessagePath, 'utf8').trim();
    }
  } catch {
    /* handled below */
  }
  result.text = finalText;

  if (res.timedOut) {
    result.error = `Codex timed out after ${formatDuration(res.durationMs)}`;
  } else if (!res.ok) {
    result.error = errorMessage([
      `Codex exited with code ${res.exitCode}${res.signal ? ` (signal ${res.signal})` : ''}`,
      result.stderrTail || tailLines(res.stdout),
    ]);
  } else if (!finalText) {
    // Fallback: try to pull the last agent message out of --json-less stdout.
    const tail = tailLines(res.stdout, 20, 3000);
    result.text = '';
    result.error = errorMessage([
      'Codex finished without writing a final message (-o file is empty)',
      tail || result.stderrTail,
    ]);
  }

  result.ok = !result.error;
  return result;
}

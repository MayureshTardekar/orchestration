import { spawnCommand } from '../exec.js';
import { formatDuration } from '../util.js';
import {
  baseResult,
  errorMessage,
  notFoundHint,
  pointerPrompt,
  saveProviderLogs,
  tailLines,
} from './common.js';

const INSTALL_HINT =
  'Install it with: irm https://antigravity.google/cli/install.ps1 | iex (PowerShell) — then run `agy` once interactively to sign in.';

/**
 * Antigravity adapter — PLAN.md §7.3
 *   agy -p "<pointer prompt>" --output-format json [--model slug] [--effort level]
 *       [--mode=auto|accept-edits|plan] [--dangerously-skip-permissions]
 *       [--json-schema schemaPath] [--print-timeout <n>m]
 *
 * stdout is a single JSON envelope: { status, response, structured_output, error, usage, conversation_id }.
 */
export async function runAntigravity(req) {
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
  const command = providerConfig.command || 'agy';
  const pointer = req.briefPointer || pointerPrompt(repo, briefPath);

  const args = ['-p', pointer, '--output-format', 'json'];
  if (roleConfig.model) args.push('--model', roleConfig.model);
  if (roleConfig.effort) args.push('--effort', roleConfig.effort);

  if (write) {
    const mode = roleConfig.mode || providerConfig.mode || 'auto';
    args.push(`--mode=${mode}`);
    if (providerConfig.skipPermissions) args.push('--dangerously-skip-permissions');
  } else {
    const mode = roleConfig.mode || 'plan';
    args.push(`--mode=${mode}`);
  }

  if (schemaPath) args.push('--json-schema', schemaPath);
  if (timeoutMs && timeoutMs > 0) {
    args.push('--print-timeout', `${Math.max(1, Math.ceil(timeoutMs / 60000))}m`);
  }
  if (Array.isArray(roleConfig.extraArgs)) args.push(...roleConfig.extraArgs);
  if (Array.isArray(providerConfig.extraArgs)) args.push(...providerConfig.extraArgs);

  const res = await spawnCommand(command, args, { cwd: repo, timeoutMs });

  const result = baseResult('antigravity', res);
  const logs = saveProviderLogs(stageDir, 'antigravity', res);
  result.stdoutPath = logs.stdoutPath;
  result.stderrPath = logs.stderrPath;
  result.stderrTail = tailLines(res.stderr);

  if (res.notFound) {
    result.error = notFoundHint('antigravity', command, INSTALL_HINT);
    return result;
  }

  // Parse the single JSON envelope from stdout.
  let envelope = null;
  const trimmed = (res.stdout || '').trim();
  if (trimmed) {
    try {
      envelope = JSON.parse(trimmed);
    } catch {
      // Tolerate stray noise before/after the JSON object.
      const first = trimmed.indexOf('{');
      const last = trimmed.lastIndexOf('}');
      if (first !== -1 && last > first) {
        try {
          envelope = JSON.parse(trimmed.slice(first, last + 1));
        } catch {
          envelope = null;
        }
      }
    }
  }

  const rawError = envelope && typeof envelope.error === 'string' ? envelope.error : '';
  const status = envelope && typeof envelope.status === 'string' ? envelope.status : null;
  const authIssue = /authentication required|not signed in|sign in|login/i.test(
    `${rawError}\n${result.stderrTail}`,
  );

  if (envelope) {
    result.text = typeof envelope.response === 'string' ? envelope.response.trim() : '';
    result.json = envelope.structured_output ?? null;
    result.sessionId = envelope.conversation_id || null;
    result.usage = envelope.usage || null;
  }

  if (res.timedOut) {
    result.error = `Antigravity timed out after ${formatDuration(res.durationMs)}`;
  } else if (authIssue) {
    result.error = errorMessage([
      'Antigravity CLI is not signed in (authentication required)',
      rawError || result.stderrTail,
      'Run `agy` once in an interactive terminal to sign in; headless mode then reuses the cached credentials.',
    ]);
  } else if (!envelope) {
    result.error = errorMessage([
      `Antigravity exited with code ${res.exitCode} and produced no JSON envelope`,
      result.stderrTail || tailLines(res.stdout),
    ]);
  } else if (!res.ok || status !== 'SUCCESS') {
    result.error = errorMessage([
      `Antigravity run status: ${status || 'UNKNOWN'}`,
      rawError,
      result.stderrTail,
    ]);
  } else if (!result.text && !result.json) {
    result.error = 'Antigravity returned an empty response';
  }

  result.ok = !result.error;
  return result;
}

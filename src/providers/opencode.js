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

const INSTALL_HINT = 'Install it (npm i -g opencode-ai) or make sure it is on PATH.';

/**
 * OpenCode adapter — PLAN.md §7.1
 *   opencode run --format json --agent <agent> --model <model> --auto <pointer prompt>
 *
 * Parses the NDJSON event stream: concatenates `text` parts and sums
 * per-step cost/tokens.
 */
export async function runOpencode(req) {
  const {
    repo,
    providerConfig = {},
    roleConfig = {},
    briefPath,
    stageDir,
    timeoutMs,
  } = req;
  const command = providerConfig.command || 'opencode';
  const pointer = req.briefPointer || pointerPrompt(repo, briefPath);

  const args = ['run', '--format', 'json'];
  if (roleConfig.agent) args.push('--agent', roleConfig.agent);
  if (roleConfig.model) args.push('--model', roleConfig.model);
  if (Array.isArray(roleConfig.extraArgs)) args.push(...roleConfig.extraArgs);
  args.push('--auto');
  if (Array.isArray(providerConfig.extraArgs)) args.push(...providerConfig.extraArgs);
  args.push(pointer);

  const res = await spawnCommand(command, args, { cwd: repo, timeoutMs });

  const result = baseResult('opencode', res);
  const logs = saveProviderLogs(stageDir, 'opencode', res);
  result.stdoutPath = logs.stdoutPath;
  result.stderrPath = logs.stderrPath;

  if (res.notFound) {
    result.error = notFoundHint('opencode', command, INSTALL_HINT);
    return result;
  }

  // Parse NDJSON events.
  const textParts = [];
  let sessionId = null;
  let cost = 0;
  let tokenTotals = null;
  const errorMessages = [];
  let eventCount = 0;

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    eventCount++;
    if (!sessionId && typeof ev.sessionID === 'string') sessionId = ev.sessionID;
    if (ev.type === 'text' && ev.part && typeof ev.part.text === 'string') {
      if (ev.part.text.length > 0) textParts.push(ev.part.text);
    } else if (ev.type === 'step_finish' && ev.part) {
      if (typeof ev.part.cost === 'number' && Number.isFinite(ev.part.cost)) {
        cost += ev.part.cost;
      }
      const t = ev.part.tokens;
      if (t && typeof t === 'object') {
        if (!tokenTotals) tokenTotals = { input: 0, output: 0, reasoning: 0 };
        tokenTotals.input += Number(t.input) || 0;
        tokenTotals.output += Number(t.output) || 0;
        tokenTotals.reasoning += Number(t.reasoning) || 0;
      }
    } else if (ev.type === 'error') {
      const msg = ev.error?.message || ev.error?.data?.message || ev.message;
      if (msg) errorMessages.push(String(msg));
    }
  }

  // Fallback: plain text stdout (e.g. if --format json produced no events).
  const text = eventCount > 0 ? textParts.join('\n') : res.stdout;

  result.text = text.trim();
  result.sessionId = sessionId;
  result.cost = tokenTotals ? Number(cost.toFixed(6)) : cost || null;
  result.tokens = tokenTotals;
  result.stderrTail = tailLines(res.stderr);

  if (res.timedOut) {
    result.error = `OpenCode timed out after ${formatDuration(res.durationMs)}`;
  } else if (!res.ok) {
    result.error = errorMessage([
      `OpenCode exited with code ${res.exitCode}${res.signal ? ` (signal ${res.signal})` : ''}`,
      errorMessages[errorMessages.length - 1],
      result.stderrTail,
    ]);
  } else if (errorMessages.length > 0 && !result.text) {
    result.error = errorMessages[errorMessages.length - 1];
  } else if (!result.text) {
    result.error = errorMessage(['OpenCode returned an empty response', result.stderrTail]);
  }

  result.ok = !result.error;
  return result;
}

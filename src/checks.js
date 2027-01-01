import fs from 'node:fs';
import path from 'node:path';
import { spawnShell } from './exec.js';
import { ensureDir, formatDuration, nowIso, truncateTail, uniqueStrings } from './util.js';

/**
 * Run harness-owned verification commands (global config checks + per-phase
 * checks). Exit codes are the source of truth; agent claims are ignored.
 *
 * @param {string[]} commands
 * @param {{cwd: string, timeoutMs?: number, logFile?: string|null}} options
 * @returns {Promise<{ok: boolean, skipped: boolean, ranAt: string, commands: Array<object>}>}
 */
export async function runChecks(commands, { cwd, timeoutMs = 15 * 60 * 1000, logFile = null } = {}) {
  const list = uniqueStrings(
    (Array.isArray(commands) ? commands : [])
      .map((c) => (typeof c === 'string' ? c.trim() : ''))
      .filter(Boolean),
  );
  const ranAt = nowIso();
  if (list.length === 0) {
    return { ok: true, skipped: true, ranAt, commands: [] };
  }

  if (logFile) {
    ensureDir(path.dirname(logFile));
    fs.writeFileSync(logFile, `# harness checks — ${ranAt}\n# cwd: ${cwd}\n`);
  }

  const results = [];
  for (const command of list) {
    const res = await spawnShell(command, { cwd, timeoutMs });
    const combined = [res.stdout || '', res.stderr || ''].filter(Boolean).join('\n');
    const entry = {
      command,
      ok: Boolean(res.ok),
      exitCode: res.exitCode ?? null,
      signal: res.signal || null,
      timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs ?? 0,
      outputTail: truncateTail(combined, 4000),
    };
    if (res.error) entry.error = res.error;
    results.push(entry);

    if (logFile) {
      const header = `\n$ ${command}\n`;
      const status = entry.timedOut
        ? `[TIMED OUT after ${formatDuration(entry.durationMs)}]`
        : `[exit ${entry.exitCode ?? 'null'} in ${formatDuration(entry.durationMs)}]`;
      fs.appendFileSync(logFile, `${header}${combined}\n${status}\n`);
    }
  }

  const ok = results.every((r) => r.ok);
  return { ok, skipped: false, ranAt, commands: results };
}

/** One-line human summary, e.g. "PASS (2 commands, 8.4s)". */
export function checksSummary(result) {
  if (!result) return 'not run';
  if (result.skipped) return 'PASS (skipped: no checks configured)';
  const totalMs = result.commands.reduce((sum, c) => sum + (c.durationMs || 0), 0);
  const n = result.commands.length;
  const label = result.ok ? 'PASS' : 'FAIL';
  return `${label} (${n} command${n === 1 ? '' : 's'}, ${formatDuration(totalMs)})`;
}

/** Human-readable check results for inclusion in agent briefs. */
export function formatChecksForBrief(result, { maxPerCommand = 3000 } = {}) {
  if (!result) return 'No checks have been run.';
  if (result.skipped) {
    return 'Checks: SKIPPED (no global or phase checks are configured). Rely on code inspection, git diff and phase acceptance criteria.';
  }
  const lines = [`Overall checks: ${result.ok ? 'PASS' : 'FAIL'} (${result.commands.length} command${result.commands.length === 1 ? '' : 's'})`];
  for (const c of result.commands) {
    const status = c.ok
      ? `PASS (exit 0, ${formatDuration(c.durationMs)})`
      : c.timedOut
        ? `FAIL (timed out after ${formatDuration(c.durationMs)})`
        : `FAIL (exit ${c.exitCode}${c.signal ? `, signal ${c.signal}` : ''}, ${formatDuration(c.durationMs)})`;
    lines.push('');
    lines.push(`### \`${c.command}\` — ${status}`);
    const tail = truncateTail(c.outputTail || '', maxPerCommand).trim();
    if (tail) {
      lines.push('```text');
      lines.push(tail);
      lines.push('```');
    } else {
      lines.push('(no output)');
    }
  }
  return lines.join('\n');
}

/**
 * Feedback text handed to the implementer after failed checks: failed
 * commands plus the tail of their output.
 */
export function formatCheckFeedback(result, { maxChars = 6000 } = {}) {
  const failed = (result?.commands || []).filter((c) => !c.ok);
  if (failed.length === 0) return '';
  const parts = [];
  for (const c of failed) {
    const status = c.timedOut
      ? `timed out after ${formatDuration(c.durationMs)}`
      : `exit code ${c.exitCode}`;
    parts.push(`$ ${c.command}   # FAILED: ${status}`);
    parts.push((c.outputTail || '(no output)').trim());
    parts.push('');
  }
  return truncateTail(parts.join('\n').trim(), maxChars);
}

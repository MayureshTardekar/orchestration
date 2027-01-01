import fs from 'node:fs';
import path from 'node:path';
import { ensureDir, toPosix } from '../util.js';

/**
 * Short prompt passed on the CLI: all providers get a brief file inside the
 * repo and are told to read it (avoids Windows command-line length limits).
 */
export function pointerPrompt(repo, briefPath) {
  const rel = toPosix(path.relative(repo, briefPath));
  return `Read the task brief at ${rel} and follow it exactly.`;
}

/** Absolute path of the brief, for use inside stdin prompts. */
export function absoluteBriefPath(briefPath) {
  return path.resolve(briefPath);
}

/**
 * Persist raw stdout/stderr of a provider call into the stage dir.
 */
export function saveProviderLogs(stageDir, provider, res) {
  ensureDir(stageDir);
  const stdoutPath = path.join(stageDir, `${provider}.stdout.log`);
  const stderrPath = path.join(stageDir, `${provider}.stderr.log`);
  fs.writeFileSync(stdoutPath, res.stdout || '');
  fs.writeFileSync(stderrPath, res.stderr || '');
  return { stdoutPath, stderrPath };
}

export function tailLines(text, maxLines = 12, maxChars = 2000) {
  const lines = String(text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
  const tail = lines.slice(-maxLines).join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

export function errorMessage(parts) {
  return parts
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .join(' — ');
}

export function baseResult(provider, res, extra = {}) {
  return {
    provider,
    ok: false,
    command: res.command,
    resolved: res.resolved || null,
    args: res.args || [],
    exitCode: res.exitCode ?? null,
    timedOut: Boolean(res.timedOut),
    durationMs: res.durationMs ?? 0,
    notFound: Boolean(res.notFound),
    text: '',
    json: null,
    sessionId: null,
    usage: null,
    cost: null,
    tokens: null,
    error: null,
    stdoutPath: null,
    stderrPath: null,
    stderrTail: '',
    ...extra,
  };
}

export function notFoundHint(provider, command, installHint) {
  const label =
    provider === 'opencode'
      ? 'OpenCode CLI'
      : provider === 'codex'
        ? 'Codex CLI'
        : provider === 'antigravity'
          ? 'Antigravity CLI'
          : provider;
  const hint = installHint ? ` ${installHint}` : '';
  return `${label} command '${command}' was not found.${hint} Or set providers.${provider}.command in harness.config.json to its full path.`;
}

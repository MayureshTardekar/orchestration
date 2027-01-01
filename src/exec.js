import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Cross-platform command execution used by provider adapters and the checks
 * runner. Handles Windows `.cmd` shims, stdin, streaming line callbacks and
 * timeouts that kill the whole process tree.
 */

const isWin = process.platform === 'win32';
const MAX_OUTPUT_CHARS = 10 * 1024 * 1024;
const WIN_EXEC_EXTS = ['.exe', '.cmd', '.bat', '.com'];

/**
 * Resolve a command name or path to an executable file.
 * On Windows, prefers `.exe` > `.cmd` > `.bat` > `.com`.
 * @returns {string|null}
 */
export function resolveCommand(command, env = process.env, cwd = process.cwd()) {
  if (!command || typeof command !== 'string') return null;
  const hasSep = command.includes('/') || command.includes('\\') || path.isAbsolute(command);

  if (hasSep) {
    const base = path.resolve(cwd, command);
    if (!isWin) return isFile(base) ? base : null;
    const ext = path.extname(base).toLowerCase();
    const tries = WIN_EXEC_EXTS.includes(ext)
      ? [base]
      : [...WIN_EXEC_EXTS.map((e) => base + e), base];
    return tries.find((p) => isFile(p)) || null;
  }

  // Search PATH directories. On Windows, per directory prefer .exe > .cmd > .bat.
  // Copying process.env on Windows loses its case-insensitive lookup.
  const pathValue = env.PATH ?? env.Path ?? (isWin ? env[Object.keys(env).find(k => k.toLowerCase() === 'path')] : '') ?? '';
  const dirs = String(pathValue).split(path.delimiter).filter(Boolean);
  const exts = isWin
    ? path.extname(command)
      ? ['']
      : WIN_EXEC_EXTS
    : [''];
  for (const dir of dirs) {
    const cleanDir = dir.replace(/^"|"$/g, '');
    for (const ext of exts) {
      const p = path.join(cleanDir, command + ext);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Quote one argument for `cmd.exe` (and the MS C runtime used by most CLIs).
 */
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (s === '') return '""';
  // Safe unquoted characters: no whitespace and no cmd metacharacters.
  if (!/[\s"&|<>^()%!;,]/.test(s)) return s;
  // Escape embedded double quotes using the MS C runtime convention and
  // double trailing backslashes so the closing quote is not escaped.
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

function comspec() {
  return process.env.ComSpec || 'cmd.exe';
}

function spawnCmdExe(exePath, args, { cwd, env }) {
  const line = [quoteCmdArg(exePath), ...args.map(quoteCmdArg)].join(' ');
  // cmd /s /c "<line>": the outer quotes are stripped by cmd, everything
  // inside is passed through verbatim.
  return spawn(comspec(), ['/d', '/s', '/c', `"${line}"`], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (isWin) {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

/**
 * Attach collectors + timeout + stdin handling to a spawned child.
 */
function collect(child, opts) {
  const {
    stdin,
    timeoutMs = 0,
    onStdoutLine,
    onStderrLine,
    maxOutputChars = MAX_OUTPUT_CHARS,
    startedAt = Date.now(),
    meta = {},
  } = opts;

  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    let timer = null;
    const outLines = { buf: '' };
    const errLines = { buf: '' };

    const append = (stream, chunk) => {
      const text = chunk.toString('utf8');
      if (stream === 'stdout') {
        if (stdout.length < maxOutputChars) {
          const room = maxOutputChars - stdout.length;
          if (text.length > room) stdoutTruncated = true;
          stdout += text.slice(0, room);
        } else {
          stdoutTruncated = true;
        }
      } else if (stderr.length < maxOutputChars) {
        const room = maxOutputChars - stderr.length;
        if (text.length > room) stderrTruncated = true;
        stderr += text.slice(0, room);
      } else {
        stderrTruncated = true;
      }
    };

    const feedLines = (text, state, cb) => {
      if (typeof cb !== 'function') return;
      state.buf += text;
      let idx;
      while ((idx = state.buf.indexOf('\n')) !== -1) {
        const line = state.buf.slice(0, idx).replace(/\r$/, '');
        state.buf = state.buf.slice(idx + 1);
        try {
          cb(line);
        } catch {
          /* listener errors never break collection */
        }
      }
    };

    const flushLines = (state, cb) => {
      if (typeof cb === 'function' && state.buf.length > 0) {
        const line = state.buf.replace(/\r$/, '');
        state.buf = '';
        try {
          cb(line);
        } catch {
          /* ignore */
        }
      }
    };

    const finish = (extra) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      flushLines(outLines, onStdoutLine);
      flushLines(errLines, onStderrLine);
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        ...meta,
        ...extra,
      });
    };

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      append('stdout', chunk);
      feedLines(text, outLines, onStdoutLine);
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      append('stderr', chunk);
      feedLines(text, errLines, onStderrLine);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        error: err.message,
        spawnErrorCode: err.code || null,
        notFound: err.code === 'ENOENT',
      });
    });

    child.on('close', (code, signal) => {
      finish({
        ok: code === 0 && !timedOut,
        exitCode: code,
        signal: signal || null,
      });
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        // Safety net for children that ignore taskkill / SIGKILL.
        setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }, 3000).unref?.();
      }, timeoutMs);
    }

    if (child.stdin) {
      child.stdin.on('error', () => {
        /* EPIPE when the child exits before reading stdin */
      });
      if (stdin !== undefined && stdin !== null) child.stdin.end(String(stdin));
      else child.stdin.end();
    }
  });
}

/**
 * Spawn an executable with an argument array (no shell interpolation of
 * arguments). Windows `.cmd`/`.bat` files are run through `cmd.exe`.
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {{cwd?:string, env?:Record<string,string>, stdin?:string|Buffer, timeoutMs?:number,
 *          onStdoutLine?:(line:string)=>void, onStderrLine?:(line:string)=>void,
 *          maxOutputChars?:number}} [options]
 */
export function spawnCommand(command, args = [], options = {}) {
  const startedAt = Date.now();
  const cwd = options.cwd || process.cwd();
  const env = { ...process.env, ...(options.env || {}) };
  const resolved = resolveCommand(command, env, cwd);
  const meta = { command, args: [...args], cwd, resolved: resolved || null };

  if (!resolved) {
    const message = isWin
      ? `Command '${command}' was not found on PATH`
      : `Command '${command}' was not found`;
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: 0,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      error: message,
      spawnErrorCode: 'ENOENT',
      notFound: true,
      ...meta,
    });
  }

  let child;
  try {
    if (isWin && /\.(cmd|bat|com)$/i.test(resolved)) {
      child = spawnCmdExe(resolved, args, { cwd, env });
    } else {
      child = spawn(resolved, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: !isWin,
      });
    }
  } catch (err) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      error: err.message,
      spawnErrorCode: err.code || null,
      notFound: err.code === 'ENOENT',
      ...meta,
    });
  }

  return collect(child, {
    stdin: options.stdin,
    timeoutMs: options.timeoutMs,
    onStdoutLine: options.onStdoutLine,
    onStderrLine: options.onStderrLine,
    maxOutputChars: options.maxOutputChars,
    startedAt,
    meta,
  });
}

/**
 * Run a shell command line through the platform shell (`cmd.exe` on Windows,
 * `/bin/sh` elsewhere). Used for user/plan-configured checks.
 *
 * @param {string} commandLine
 * @param {{cwd?:string, env?:Record<string,string>, timeoutMs?:number,
 *          onStdoutLine?:(line:string)=>void, onStderrLine?:(line:string)=>void,
 *          maxOutputChars?:number}} [options]
 */
export function spawnShell(commandLine, options = {}) {
  const startedAt = Date.now();
  const cwd = options.cwd || process.cwd();
  const env = { ...process.env, ...(options.env || {}) };
  const meta = { command: commandLine, args: [], cwd, resolved: isWin ? comspec() : '/bin/sh' };

  let child;
  try {
    if (isWin) {
      // cmd /s /c "<line>": outer quotes are stripped, the inner line runs as-is.
      child = spawn(comspec(), ['/d', '/s', '/c', `"${String(commandLine)}"`], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else {
      child = spawn('/bin/sh', ['-c', String(commandLine)], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    }
  } catch (err) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      error: err.message,
      spawnErrorCode: err.code || null,
      ...meta,
    });
  }

  return collect(child, {
    timeoutMs: options.timeoutMs,
    onStdoutLine: options.onStdoutLine,
    onStderrLine: options.onStderrLine,
    maxOutputChars: options.maxOutputChars,
    startedAt,
    meta,
  });
}

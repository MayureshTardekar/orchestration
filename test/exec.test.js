import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  quoteCmdArg,
  resolveCommand,
  spawnCommand,
  spawnShell,
} from '../src/exec.js';
import { echoCliPath, makeTempDir, removeDir } from '../test-utils/helpers.js';

const node = process.execPath;
const isWin = process.platform === 'win32';

test('spawnCommand runs node and captures stdout', async () => {
  const res = await spawnCommand(node, ['-e', 'console.log("hello-from-node")']);
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.match(res.stdout, /hello-from-node/);
  assert.equal(res.timedOut, false);
  assert.ok(res.durationMs >= 0);
});

test('spawnCommand passes stdin to the child', async () => {
  const res = await spawnCommand(node, [echoCliPath, '--stdin', 'arg with space'], {
    stdin: 'hello stdin\n',
  });
  assert.equal(res.ok, true);
  const parsed = JSON.parse(res.stdout.trim());
  assert.deepEqual(parsed.args, ['--stdin', 'arg with space']);
  assert.equal(parsed.stdin, 'hello stdin');
});

test('spawnCommand reports non-zero exit codes and stderr', async () => {
  const res = await spawnCommand(node, [echoCliPath, '--exit3']);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 3);
  assert.match(res.stderr, /boom from echo-cli/);
  assert.equal(res.timedOut, false);
});

test('spawnCommand times out and kills the process tree', async () => {
  const started = Date.now();
  const res = await spawnCommand(node, [echoCliPath, '--sleep'], { timeoutMs: 700 });
  const elapsed = Date.now() - started;
  assert.equal(res.timedOut, true);
  assert.equal(res.ok, false);
  assert.ok(elapsed < 15000, `timeout took too long: ${elapsed}ms`);
});

test('spawnCommand fires onStdoutLine callbacks', async () => {
  const lines = [];
  const res = await spawnCommand(node, [echoCliPath, 'one', 'two'], {
    onStdoutLine: (line) => lines.push(line),
  });
  assert.equal(res.ok, true);
  assert.equal(lines.length, 1);
  assert.deepEqual(JSON.parse(lines[0]).args, ['one', 'two']);
});

test('spawnCommand returns a friendly error for missing commands', async () => {
  const res = await spawnCommand('definitely-not-a-real-command-xyz-123');
  assert.equal(res.ok, false);
  assert.equal(res.notFound, true);
  assert.match(res.error, /not found/);
});

test('resolveCommand finds executables on a custom PATH', () => {
  const dir = makeTempDir();
  try {
    const exe = isWin ? 'myfakecli.cmd' : 'myfakecli';
    const file = path.join(dir, exe);
    fs.writeFileSync(file, isWin ? '@echo off\r\necho ok\r\n' : '#!/bin/sh\necho ok\n');
    if (!isWin) fs.chmodSync(file, 0o755);
    const env = { ...process.env, PATH: dir + path.delimiter + (process.env.PATH || '') };
    const resolved = resolveCommand('myfakecli', env);
    assert.equal(resolved, file);
    assert.equal(resolveCommand('myfakecli-nope', env), null);
  } finally {
    removeDir(dir);
  }
});

test('Windows .cmd shims run with quoted arguments and stdin', { skip: !isWin }, async () => {
  const dir = makeTempDir();
  try {
    const cmdPath = path.join(dir, 'fake cli.cmd');
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${node}" "${echoCliPath}" %*\r\n`,
    );
    const res = await spawnCommand(cmdPath, ['run', 'hello world', '--stdin', 'a&b'], {
      stdin: 'piped-data',
    });
    assert.equal(res.ok, true, `stderr: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim());
    assert.deepEqual(parsed.args, ['run', 'hello world', '--stdin', 'a&b']);
    assert.equal(parsed.stdin, 'piped-data');
  } finally {
    removeDir(dir);
  }
});

test('Windows resolves .cmd via PATH and runs it', { skip: !isWin }, async () => {
  const dir = makeTempDir();
  try {
    fs.writeFileSync(
      path.join(dir, 'pathtest.cmd'),
      `@echo off\r\n"${node}" "${echoCliPath}" %*\r\n`,
    );
    const res = await spawnCommand('pathtest', ['--version'], {
      env: { PATH: dir + ';' + (process.env.PATH || '') },
    });
    assert.equal(res.ok, true, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /echo-cli 1\.2\.3/);
  } finally {
    removeDir(dir);
  }
});

test('quoteCmdArg quotes spaces and metacharacters', { skip: !isWin }, () => {
  assert.equal(quoteCmdArg('simple'), 'simple');
  assert.equal(quoteCmdArg('hello world'), '"hello world"');
  assert.equal(quoteCmdArg('a&b'), '"a&b"');
  assert.equal(quoteCmdArg(''), '""');
});

test('spawnShell runs a shell line with inner quotes', async () => {
  const line = `"${node}" -e "process.stdout.write('SHELL_' + 'OK')"`;
  const res = await spawnShell(line);
  assert.equal(res.ok, true, `stderr: ${res.stderr}`);
  assert.match(res.stdout, /SHELL_OK/);
});

test('spawnShell captures failing exit codes', async () => {
  const res = await spawnShell(`"${node}" -e "process.exit(7)"`);
  assert.equal(res.ok, false);
  assert.equal(res.exitCode, 7);
});

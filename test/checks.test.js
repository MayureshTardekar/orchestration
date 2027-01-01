import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  checksSummary,
  formatCheckFeedback,
  formatChecksForBrief,
  runChecks,
} from '../src/checks.js';
import { makeTempDir, removeDir } from '../test-utils/helpers.js';

function nodeCmd(code) {
  return `"${process.execPath}" -e "${code.replace(/"/g, '\\"')}"`;
}

test('runChecks with no commands is skipped and ok', async () => {
  const res = await runChecks([], { cwd: process.cwd() });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.deepEqual(res.commands, []);
  assert.ok(res.ranAt);
  assert.equal(checksSummary(res), 'PASS (skipped: no checks configured)');
  assert.match(formatChecksForBrief(res), /SKIPPED/);
  assert.equal(formatCheckFeedback(res), '');
  // non-array / blank entries also count as empty
  const blank = await runChecks(['  ', ''], { cwd: process.cwd() });
  assert.equal(blank.skipped, true);
});

test('runChecks passes, dedupes commands, captures output and writes the log', async () => {
  const dir = makeTempDir('harness-checks-');
  try {
    const logFile = path.join(dir, 'logs', 'checks.log');
    const pass = nodeCmd("console.log('alpha-out'); console.error('alpha-err')");
    const res = await runChecks([pass, `  ${pass}  `, pass], {
      cwd: dir,
      logFile,
      timeoutMs: 30_000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.skipped, false);
    assert.equal(res.commands.length, 1, 'duplicate commands are removed');
    const [c] = res.commands;
    assert.equal(c.ok, true);
    assert.equal(c.exitCode, 0);
    assert.equal(c.timedOut, false);
    assert.match(c.outputTail, /alpha-out/);
    assert.match(c.outputTail, /alpha-err/);
    assert.ok(c.durationMs >= 0);

    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /# harness checks/);
    assert.match(log, /alpha-out/);
    assert.match(log, /\[exit 0 in /);

    assert.match(checksSummary(res), /^PASS \(1 command, /);
    const brief = formatChecksForBrief(res);
    assert.match(brief, /Overall checks: PASS \(1 command\)/);
    assert.match(brief, /alpha-err/);
    assert.equal(formatCheckFeedback(res), '');
  } finally {
    removeDir(dir);
  }
});

test('runChecks reports failures, captures stderr tail and builds feedback', async () => {
  const dir = makeTempDir('harness-checks-');
  try {
    const logFile = path.join(dir, 'checks.log');
    const pass = nodeCmd("console.log('fine')");
    const fail = nodeCmd("console.error('AssertionError: expected 1 to equal 2'); process.exit(3)");
    const res = await runChecks([pass, fail], { cwd: dir, logFile, timeoutMs: 30_000 });
    assert.equal(res.ok, false);
    assert.equal(res.commands.length, 2);
    assert.equal(res.commands[0].ok, true);
    assert.equal(res.commands[1].ok, false);
    assert.equal(res.commands[1].exitCode, 3);
    assert.match(res.commands[1].outputTail, /AssertionError: expected 1 to equal 2/);

    assert.match(checksSummary(res), /^FAIL \(2 commands, /);
    const brief = formatChecksForBrief(res);
    assert.match(brief, /Overall checks: FAIL/);
    assert.match(brief, /AssertionError/);
    const feedback = formatCheckFeedback(res);
    assert.match(feedback, /exit code 3/);
    assert.match(feedback, /AssertionError/);
    assert.doesNotMatch(feedback, /fine/, 'passing commands are not part of the failure feedback');

    const log = fs.readFileSync(logFile, 'utf8');
    assert.match(log, /\[exit 3 in /);
  } finally {
    removeDir(dir);
  }
});

test('runChecks kills timed-out commands and marks them as timed out', async () => {
  const dir = makeTempDir('harness-checks-');
  try {
    const slow = nodeCmd('setTimeout(() => {}, 15000)');
    const start = Date.now();
    const res = await runChecks([slow], { cwd: dir, timeoutMs: 500 });
    const elapsed = Date.now() - start;
    assert.equal(res.ok, false);
    assert.equal(res.commands.length, 1);
    const [c] = res.commands;
    assert.equal(c.ok, false);
    assert.equal(c.timedOut, true);
    assert.ok(elapsed < 8000, `timed-out command should be killed promptly (took ${elapsed}ms)`);
    assert.match(formatChecksForBrief(res), /timed out/);
    assert.match(formatCheckFeedback(res), /timed out/);
  } finally {
    removeDir(dir);
  }
});

test('runChecks truncates very long output to the tail', async () => {
  const dir = makeTempDir('harness-checks-');
  try {
    const noisy = nodeCmd("for (let i = 0; i < 700; i++) console.log('line-' + i + '-xxxxxxxxxxxxxxxx')");
    const res = await runChecks([noisy], { cwd: dir, timeoutMs: 30_000 });
    assert.equal(res.ok, true);
    const tail = res.commands[0].outputTail;
    assert.ok(tail.length <= 4100, `tail should be bounded (got ${tail.length})`);
    assert.match(tail, /line-699-/);
    assert.match(tail, /truncated/);
  } finally {
    removeDir(dir);
  }
});
